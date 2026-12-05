// The caller opts in only for @lezer/markdown parseCode with Markdown's five
// built-in embedding hosts. Other mixed parsers keep their ordinary fragments.
export function staticMixedSnapshot({ Tree, TreeBuffer, TreeFragment, nodeSet }) {
  const hostNames = new Set(['CodeBlock', 'FencedCode', 'HTMLBlock', 'HTMLTag', 'CommentBlock']);
  const hostTypes = nodeSet.types.map(type => hostNames.has(type.name));
  const cache = new WeakMap();

  function inspect(root) {
    const paths = new WeakSet(), hosts = [];
    function visit(tree, offset) {
      if (hosts.length > 32) return false;
      if (tree instanceof TreeBuffer) {
        const buffer = tree.buffer;
        let hasHost = false;
        for (let i = 0; i < buffer.length; i += 4) {
          if (!hostTypes[buffer[i]]) continue;
          hosts.push([offset + buffer[i + 1], offset + buffer[i + 2]]);
          hasHost = true;
          if (hosts.length > 32) break;
        }
        return hasHost;
      }
      let hasHost = hostTypes[tree.type.id];
      if (hasHost) hosts.push([offset, offset + tree.length]);
      for (let i = 0; i < tree.children.length && hosts.length <= 32; i++) {
        if (visit(tree.children[i], offset + tree.positions[i])) hasHost = true;
      }
      if (hasHost) paths.add(tree);
      return hasHost;
    }
    visit(root, 0);
    if (hosts.length > 32 || hosts.some(([from, to]) => from >= to)) return null;
    const safe = [];
    let end = 0;
    for (const [from, to] of hosts.sort((a, b) => a[0] - b[0])) {
      if (end < from) safe.push([end, from]);
      end = Math.max(end, to);
    }
    if (end < root.length) safe.push([end, root.length]);
    if (!safe.length) return null;
    return { paths, safe };
  }

  return function fork(root) {
    if (!cache.has(root)) cache.set(root, inspect(root));
    const plan = cache.get(root);
    if (!plan) return null;
    function copy(tree) {
      if (!plan.paths.has(tree)) return tree;
      // MixedParse sets a host's props, or replaces a TreeBuffer in the
      // nearest Tree's children. The buffer and position arrays are read-only.
      return new Tree(tree.type, tree.children.map(copy), tree.positions, tree.length, tree.propValues);
    }
    const tree = copy(root);
    const fragments = plan.safe.map(([from, to]) => new TreeFragment(from, to, tree, 0));
    return { tree, fragments };
  };
}
