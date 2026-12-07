/**
 * MySQL Introspection Tools - Graph Algorithms
 *
 * Pure graph algorithms: cycle detection, topological sort, depth calculation.
 * No database dependencies — operates on adjacency lists.
 */

// =============================================================================
// Graph algorithms
// =============================================================================

/**
 * Detect circular dependencies using DFS
 */
export function detectCycles(adjacency: Map<string, string[]>): string[][] {
  const cycles: string[][] = [];
  const visited = new Set<string>();
  const inStack = new Set<string>();
  const stack: string[] = [];

  function dfs(node: string): void {
    if (inStack.has(node)) {
      // Found a cycle - extract it from the stack
      const cycleStart = stack.indexOf(node);
      if (cycleStart !== -1) {
        cycles.push([...stack.slice(cycleStart), node]);
      }
      return;
    }
    if (visited.has(node)) return;

    visited.add(node);
    inStack.add(node);
    stack.push(node);

    for (const neighbor of adjacency.get(node) ?? []) {
      dfs(neighbor);
    }

    stack.pop();
    inStack.delete(node);
  }

  for (const node of adjacency.keys()) {
    dfs(node);
  }

  return cycles;
}

function pushMinHeap(heap: string[], val: string): void {
  heap.push(val);
  let i = heap.length - 1;
  while (i > 0) {
    const parent = (i - 1) >> 1;
    const pVal = heap[parent];
    if (pVal === undefined || val >= pVal) break;
    heap[i] = pVal;
    heap[parent] = val;
    i = parent;
  }
}

function popMinHeap(heap: string[]): string | undefined {
  if (heap.length === 0) return undefined;
  const top = heap[0];
  const last = heap.pop();
  if (heap.length > 0 && last !== undefined) {
    heap[0] = last;
    let i = 0;
    const len = heap.length;
    while (true) {
      const left = (i << 1) + 1;
      if (left >= len) break;
      const right = left + 1;
      let smallest = left;
      const leftVal = heap[left];
      const rightVal = right < len ? heap[right] : undefined;
      if (rightVal !== undefined && leftVal !== undefined && rightVal < leftVal) {
        smallest = right;
      }
      const curVal = heap[i];
      const smallVal = heap[smallest];
      if (curVal === undefined || smallVal === undefined || curVal <= smallVal) {
        break;
      }
      heap[i] = smallVal;
      heap[smallest] = curVal;
      i = smallest;
    }
  }
  return top;
}

/**
 * Topological sort using Kahn's algorithm
 * Returns null if cycles exist
 */
export function topologicalSort(
  adjacency: Map<string, string[]>,
  allNodes: Set<string>,
): string[] | null {
  const inDegree = new Map<string, number>();
  for (const node of allNodes) {
    inDegree.set(node, 0);
  }
  for (const [, neighbors] of adjacency) {
    for (const n of neighbors) {
      inDegree.set(n, (inDegree.get(n) ?? 0) + 1);
    }
  }

  // Enqueue nodes with 0 in-degree using a binary min-heap for O((V+E) log V) deterministic ordering
  const heap: string[] = [];
  for (const [node, degree] of inDegree) {
    if (degree === 0) {
      pushMinHeap(heap, node);
    }
  }

  const result: string[] = [];
  while (heap.length > 0) {
    const node = popMinHeap(heap);
    if (node === undefined) break;
    result.push(node);

    for (const neighbor of adjacency.get(node) ?? []) {
      const newDegree = (inDegree.get(neighbor) ?? 1) - 1;
      inDegree.set(neighbor, newDegree);
      if (newDegree === 0) {
        pushMinHeap(heap, neighbor);
      }
    }
  }

  return result.length === allNodes.size ? result : null;
}

/**
 * Calculate max depth from root nodes in DAG
 */
export function calculateMaxDepth(
  adjacency: Map<string, string[]>,
  roots: string[],
): number {
  if (roots.length === 0) return 0;

  let maxDepth = 0;
  const depthMap = new Map<string, number>();

  function dfs(node: string, depth: number, visited: Set<string>): void {
    if (visited.has(node)) return;
    const currentMax = depthMap.get(node) ?? -1;
    if (depth <= currentMax) return;

    visited.add(node);
    depthMap.set(node, depth);
    if (depth > maxDepth) maxDepth = depth;

    for (const neighbor of adjacency.get(node) ?? []) {
      dfs(neighbor, depth + 1, visited);
    }
    visited.delete(node);
  }

  const visited = new Set<string>();
  for (const root of roots) {
    dfs(root, 0, visited);
  }

  return maxDepth;
}
