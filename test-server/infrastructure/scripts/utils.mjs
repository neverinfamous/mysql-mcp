/**
 * Shared utilities for the unified database ecosystem scripts.
 *
 * Provides standardized Docker/WSL detection, exec wrappers, secrets loading,
 * path resolution, and a generic bounded retry utility.
 *
 * @module utils
 */

import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import fs from 'fs/promises';
import { existsSync } from 'fs';

// ── Regex Constants (hoisted out of loops) ───────────────────────────
const ENV_LINE_RE = /^\s*([\w.-]+)\s*=\s*(.*)?$/;
const ENV_QUOTE_RE = /^['"](.*?)['"]$/;

/**
 * Resolve common script paths from an ESM `import.meta.url`.
 *
 * @param {string} importMetaUrl - The `import.meta.url` of the calling module.
 * @returns {{ __filename: string, __dirname: string, ecosystemRoot: string, repoRoot: string }}
 */
export function resolveScriptPaths(importMetaUrl) {
    const __filename = fileURLToPath(importMetaUrl);
    const __dirname = dirname(__filename);
    const ecosystemRoot = join(__dirname, '..');
    const repoRoot = join(__dirname, '../../..');
    return { __filename, __dirname, ecosystemRoot, repoRoot };
}

/**
 * Detect whether Docker should be invoked natively or proxied through WSL.
 *
 * @returns {{ dockerCmd: string, dockerBaseArgs: string[] }}
 */
export function detectDocker() {
    if (process.platform === 'win32') {
        return { dockerCmd: 'wsl', dockerBaseArgs: ['--exec', 'docker'] };
    }
    return { dockerCmd: 'docker', dockerBaseArgs: [] };
}

/**
 * Load environment variables from `.env` if present.
 * Sets `DD_API_KEY` passthrough via `WSLENV` for WSL interop.
 *
 * @param {string} repoRoot - Absolute path to the parent repository root.
 * @param {string} [ecosystemRoot] - Optional infrastructure directory path containing `.env`.
 * @returns {Promise<string>} The resolved `MYSQL_ROOT_PASSWORD` (defaults to `'root'`).
 */
export async function loadSecrets(repoRoot, ecosystemRoot) {
    const candidates = [
        ...(ecosystemRoot ? [join(ecosystemRoot, '.env')] : []),
        join(repoRoot, '.env'),
    ];
    for (const secretsPath of candidates) {
        if (!existsSync(secretsPath)) continue;
        const envConfig = await fs.readFile(secretsPath, 'utf-8');
        for (const line of envConfig.split('\n')) {
            const match = line.match(ENV_LINE_RE);
            if (match) {
                process.env[match[1]] = (match[2] || '').trim().replace(ENV_QUOTE_RE, '$1');
            }
        }
        const wslEnvEntries = (process.env.WSLENV || '').split(':').filter(Boolean);
        if (!wslEnvEntries.includes('DD_API_KEY/u')) {
            wslEnvEntries.push('DD_API_KEY/u');
            process.env.WSLENV = wslEnvEntries.join(':');
        }
        break;
    }
    return process.env.MYSQL_ROOT_PASSWORD || 'root';
}

/**
 * Execute a Docker command using the detected Docker/WSL configuration.
 *
 * @param {string} dockerCmd - The Docker binary (`'docker'` or `'wsl'`).
 * @param {string[]} dockerBaseArgs - Base args (`[]` or `['--exec', 'docker']`).
 * @param {string[]} args - The Docker command arguments (e.g., `['exec', 'mysql-node1', ...]`).
 * @param {object} [opts] - Options.
 * @param {boolean} [opts.ignoreError=false] - If true, returns `null` on error instead of throwing.
 * @param {boolean} [opts.trim=true] - If true, trims stdout output.
 * @param {string} [opts.cwd] - Working directory for the command.
 * @param {string} [opts.input] - String to pipe to stdin.
 * @returns {string | null} The stdout output, or `null` if `ignoreError` is true and the command failed.
 */
export function execDocker(dockerCmd, dockerBaseArgs, args, opts = {}) {
    const { ignoreError = false, trim = true, cwd, input } = opts;
    try {
        const result = execFileSync(dockerCmd, [...dockerBaseArgs, ...args], {
            encoding: 'utf-8',
            stdio: input ? ['pipe', 'pipe', 'pipe'] : 'pipe',
            input,
            cwd,
        });
        return trim ? result.trim() : result;
    } catch (e) {
        if (!ignoreError) {
            const msg = e instanceof Error ? e.message : String(e);
            console.error(`Error: ${msg}`);
            throw e;
        }
        return null;
    }
}

/**
 * Generic bounded retry utility with configurable delay and callback.
 *
 * @param {(attempt: number) => Promise<boolean>} fn - Async function that returns `true` when the condition is met.
 * @param {object} opts - Retry options.
 * @param {number} opts.maxAttempts - Maximum number of attempts before giving up.
 * @param {number} opts.delayMs - Delay in milliseconds between attempts.
 * @param {(attempt: number) => void | Promise<void>} [opts.onRetry] - Optional callback invoked on each retry.
 * @returns {Promise<boolean>} `true` if the condition was met, `false` if all attempts exhausted.
 */
export async function retry(fn, { maxAttempts, delayMs, onRetry }) {
    const { setTimeout } = await import('timers/promises');
    for (let i = 1; i <= maxAttempts; i++) {
        if (await fn(i)) return true;
        if (onRetry) await onRetry(i);
        if (i < maxAttempts) await setTimeout(delayMs);
    }
    return false;
}

/**
 * Registers a Windows Scheduled Task to keep WSL alive in the background.
 * Creates a hidden VBS wrapper to ensure no console windows spawn.
 * 
 * @param {string} localAppData - Path to the local app data directory (e.g., `%LOCALAPPDATA%`).
 * @returns {string} The output of the PowerShell command that checks task status.
 */
export function registerWslKeepalive(localAppData) {
    if (typeof localAppData !== 'string' || localAppData.trim().length === 0) {
        throw new Error('registerWslKeepalive requires a non-empty localAppData path');
    }

    // We execute the PS1 logic directly via a PowerShell command block
    const psScript = `
        $ErrorActionPreference = 'Stop'
        $taskName = 'WSL-KeepAlive'
        $vbsDir = Join-Path $env:LOCALAPPDATA 'wsl-keepalive'
        if (-not (Test-Path $vbsDir)) {
            New-Item -ItemType Directory -Path $vbsDir -Force | Out-Null
        }
        $vbsPath = Join-Path $vbsDir 'wsl-keepalive.vbs'
        
        $vbsContent = @"
' WSL KeepAlive - runs wsl.exe hidden (no console window) and auto-reattaches after WSL restarts
Set WshShell = CreateObject("WScript.Shell")
On Error Resume Next
Do
    WshShell.Run "wsl.exe -d Ubuntu-24.04 --exec sleep infinity", 0, True
    Err.Clear
    WScript.Sleep 15000
Loop
"@
        Set-Content -Path $vbsPath -Value $vbsContent -Encoding Ascii
        
        Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        Start-Sleep -Seconds 2
        
        $action = New-ScheduledTaskAction -Execute 'wscript.exe' -Argument "\`"$vbsPath\`""
        $trigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
        
        $settings = New-ScheduledTaskSettingsSet \`
            -AllowStartIfOnBatteries \`
            -DontStopIfGoingOnBatteries \`
            -ExecutionTimeLimit ([TimeSpan]::Zero) \`
            -RestartCount 3 \`
            -RestartInterval (New-TimeSpan -Minutes 1)
            
        $principal = New-ScheduledTaskPrincipal \`
            -UserId $env:USERNAME \`
            -LogonType Interactive \`
            -RunLevel Limited
            
        Register-ScheduledTask \`
            -TaskName $taskName \`
            -Action $action \`
            -Trigger $trigger \`
            -Settings $settings \`
            -Principal $principal \`
            -Description 'Keeps WSL2 Ubuntu distro alive for Docker services (hidden)' \`
            -Force | Out-Null
            
        Start-ScheduledTask -TaskName $taskName
        Start-Sleep -Seconds 3
        $task = Get-ScheduledTask -TaskName $taskName
        if ($task.State -ne 'Running') {
            throw "WSL-KeepAlive task failed to enter Running state (actual: $($task.State))"
        }
        Write-Output "Task state: $($task.State)"
    `;

    return execFileSync('pwsh', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psScript], {
        encoding: 'utf-8',
        timeout: 30000,
        env: { ...process.env, LOCALAPPDATA: localAppData.trim() }
    });
}
