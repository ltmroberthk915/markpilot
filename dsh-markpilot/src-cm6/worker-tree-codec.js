// Raw-tree wire format shared by the renderer and its dedicated Worker.
// Pass the exact Tree / TreeBuffer / NodeProp classes from the caller's bundle.
export function createRawTreeCodec({ Tree, TreeBuffer, NodeProp }) {
  const schema = "mp-lezer-raw-v1";
  const namedProps = [
    ["contextHash", NodeProp.contextHash],
    ["lookAhead", NodeProp.lookAhead],
  ];
  const propByName = new Map(namedProps);
  const nameById = new Map(namedProps.map(([name, prop]) => [prop.id, name]));
  const check = (ok, message) => { if (!ok) throw new RangeError(message); };
  const integer = (n) => Number.isSafeInteger(n) && n >= 0;

  function manifest(nodeSet) {
    return nodeSet.types.map((type) => [
      type.id, type.name, type.isTop, type.isError, type.isAnonymous,
    ]);
  }

  // Private Worker payloads are read-only until decoded. Structured clone preserves
  // shared references, so the renderer need only deserialize one empty array.
  const workerEmpty = Object.freeze([]);
  function encodeNode(node, nodeSet, compact) {
    if (node instanceof TreeBuffer) {
      check(node.set === nodeSet, "Raw TreeBuffer belongs to a different NodeSet");
      return { k: "b", l: node.length, b: node.buffer.slice() };
    }
    check(node instanceof Tree, "Expected a genuine Tree or TreeBuffer");
    check(nodeSet.types[node.type.id] === node.type, "Raw Tree type is absent from NodeSet");
    const values = node.propValues;
    const props = compact && !values.length ? workerEmpty : values.map(([prop, value]) => {
      const id = typeof prop === "number" ? prop : prop.id;
      const name = nameById.get(id);
      check(!!name, "Unsupported raw per-node property " + id + "; mixed/stopped trees are not raw");
      check(typeof value === "number" && Number.isFinite(value), "Invalid numeric property " + name);
      return [name, value];
    });
    return {
      k: "t", i: node.type.id, l: node.length,
      p: compact && !node.positions.length ? workerEmpty : Array.from(node.positions), v: props,
      c: compact && !node.children.length ? workerEmpty : node.children.map((child) => encodeNode(child, nodeSet, compact)),
    };
  }

  function encode(tree, nodeSet, compact = false) {
    return { schema, types: manifest(nodeSet), root: encodeNode(tree, nodeSet, compact) };
  }

  // A private worker message owns both arrays. Never transfer a parser-owned buffer.
  // Each record contains a type (or -1 for TreeBuffer), length and item count.
  // Tree records also contain a property mask, its values, and the position before each child.
  const transferredSchema = "mp-lezer-transfer-v1";
  function encodeTransfer(tree, nodeSet) {
    const records = [], buffers = [];
    let bufferWords = 0;
    function write(node) {
      if (node instanceof TreeBuffer) {
        check(node.set === nodeSet, "Raw TreeBuffer belongs to a different NodeSet");
        records.push(-1, node.length, node.buffer.length);
        buffers.push(node.buffer);
        bufferWords += node.buffer.length;
        return;
      }
      check(node instanceof Tree && nodeSet.types[node.type.id] === node.type, "Invalid raw Tree");
      const maskAt = records.push(node.type.id, node.length, node.children.length, 0) - 1;
      let mask = 0;
      const values = node.propValues;
      if (values.length) {
        const props = [];
        for (const [prop, value] of values) {
          const id = typeof prop === "number" ? prop : prop.id;
          const index = namedProps.findIndex(([, known]) => known.id === id);
          check(index >= 0 && !(mask & (1 << index)) && Number.isFinite(value), "Unsupported raw per-node property");
          props[index] = value;
          mask |= 1 << index;
        }
        records[maskAt] = mask;
        for (let i = 0; i < namedProps.length; i++) if (mask & (1 << i)) records.push(props[i]);
      }
      for (let i = 0; i < node.children.length; i++) {
        records.push(node.positions[i]);
        write(node.children[i]);
      }
    }
    write(tree);
    const words = new Uint16Array(bufferWords);
    let offset = 0;
    for (const buf of buffers) { words.set(buf, offset); offset += buf.length; }
    return {schema: transferredSchema, types: manifest(nodeSet), records: Float64Array.from(records), words};
  }

  function treeBuffer(buffer, length, nodeSet) {
    check(buffer instanceof Uint16Array && buffer.length % 4 === 0, "Invalid TreeBuffer payload");
    for (let i = 0; i < buffer.length; i += 4) {
      const id = buffer[i], from = buffer[i + 1], to = buffer[i + 2], end = buffer[i + 3];
      check(!!nodeSet.types[id], "Unknown TreeBuffer type ID");
      check(from <= to && to <= length && end >= i + 4 && end <= buffer.length && end % 4 === 0, "Invalid TreeBuffer record");
    }
    return new TreeBuffer(buffer.slice(), length, nodeSet);
  }

  function decodeTransfer({records, words}, nodeSet) {
    check(records instanceof Float64Array && words instanceof Uint16Array, "Invalid transferred tree arrays");
    let at = 0, offset = 0;
    function read() {
      const id = records[at++], length = records[at++], count = records[at++];
      check(integer(length) && integer(count), "Invalid transferred node lengths");
      if (id === -1) {
        check(count <= words.length - offset, "Truncated TreeBuffer payload");
        const buf = words.subarray(offset, offset + count);
        offset += count;
        return treeBuffer(buf, length, nodeSet);
      }
      const mask = records[at++];
      check(integer(id) && !!nodeSet.types[id] && integer(mask) && mask < (1 << namedProps.length), "Invalid transferred Tree header");
      const props = [];
      for (let i = 0; i < namedProps.length; i++) {
        if (mask & (1 << i)) {
          const value = records[at++];
          check(Number.isFinite(value), "Invalid raw property value");
          props.push([namedProps[i][1], value]);
        }
      }
      check(count <= (records.length - at) / 4, "Truncated child list");
      const children = [], positions = [];
      for (let i = 0; i < count; i++) {
        const pos = records[at++], child = read();
        check(integer(pos) && pos + child.length <= length, "Child exceeds raw node length");
        children.push(child); positions.push(pos);
      }
      return new Tree(nodeSet.types[id], children, positions, length, props);
    }
    const tree = read();
    check(at === records.length && offset === words.length, "Unexpected trailing tree records");
    return tree;
  }

  function decodeNode(node, nodeSet) {
    check(node && integer(node.l), "Invalid raw node length");
    if (node.k === "b") {
      return treeBuffer(node.b, node.l, nodeSet);
    }
    check(node.k === "t" && integer(node.i) && !!nodeSet.types[node.i], "Invalid Tree type ID");
    check(Array.isArray(node.c) && Array.isArray(node.p) && node.c.length === node.p.length, "Invalid child positions");
    check(Array.isArray(node.v), "Invalid raw properties");
    const children = node.c.map((child) => decodeNode(child, nodeSet));
    const positions = node.p.map((pos, i) => {
      check(integer(pos) && pos + children[i].length <= node.l, "Child exceeds raw node length");
      return pos;
    });
    const seen = new Set();
    const props = node.v.map(([name, value]) => {
      check(propByName.has(name) && !seen.has(name), "Unknown or duplicate raw property");
      check(typeof value === "number" && Number.isFinite(value), "Invalid raw property value");
      seen.add(name);
      return [propByName.get(name), value];
    });
    return new Tree(nodeSet.types[node.i], children, positions, node.l, props);
  }

  function decode(wire, nodeSet) {
    check(wire && (wire.schema === schema || wire.schema === transferredSchema), "Unknown raw tree schema");
    check(JSON.stringify(wire.types) === JSON.stringify(manifest(nodeSet)), "NodeSet type manifest mismatch");
    return wire.schema === transferredSchema ? decodeTransfer(wire, nodeSet) : decodeNode(wire.root, nodeSet);
  }

  return { schema, manifest, encode, encodeTransfer, decode };
}

// The enclosing wrapper must use this only for ranges [0,input.length].
// A full cached tree may extend beyond stopAt, as the public PartialParse
// contract allows. Outer MixedParse decides which sublanguages to parse.
export function createReadyPartial({ wire, nodeSet, codec, inputLength, preparedTree }) {
  let stoppedAt = null, tree = null, parsedPos = 0;
  return {
    get stoppedAt() { return stoppedAt; },
    get parsedPos() { return parsedPos; },
    stopAt(pos) {
      if (!Number.isFinite(pos)) throw new RangeError("Invalid stop position");
      if (stoppedAt !== null && pos > stoppedAt) throw new RangeError("Can't move stoppedAt forward");
      stoppedAt = pos;
    },
    advance() {
      if (!tree) {
        tree = preparedTree || codec.decode(wire, nodeSet);
        if (tree.length !== inputLength) throw new RangeError("Raw tree length does not match input");
        parsedPos = inputLength;
      }
      return tree;
    },
  };
}

// A pending Worker must not synchronously reparse a multi-megabyte Paragraph
// merely to retain the unchanged prefix's highlighting. Only the first mapped
// raw fragment is trustworthy: later fragments may lie beyond an earlier edit
// whose Worker reply has not arrived yet. Never return its mutable Tree objects
// directly, since the outer mixed-language parser attaches mounts to them.
// Only the static Markdown code/HTML wrapper opts into reading an already
// completed mixed tree. A cut through one of its hosts must re-run that parser.
const nestedMarkdownHost = new Set(['CodeBlock', 'FencedCode', 'HTMLBlock', 'HTMLTag', 'CommentBlock']);
export function pendingPrefixStop(first, changedFrom, inputLength) {
  return first && first.from === 0 && first.offset === 0 && !first.openStart
    ? Math.max(0, Math.min(changedFrom, inputLength - 1, first.to)) : 0;
}
export function copyPendingPrefix({ fragments, changedFrom, inputLength, documentType, Tree, TreeBuffer,
    publishedTree = null, publishedStop, mountedProp, viewport, ignoreMounts }) {
  const first = fragments[0], stop = pendingPrefixStop(first, changedFrom, inputLength);
  if (publishedStop != null && publishedStop !== stop) return null;
  if (publishedTree) {
    // A StreamLanguage may omit tokens beyond the current viewport or skip
    // leading source when the viewport starts deep within a long fence.
    if (viewport.to < stop) return null;
    if (viewport.from > 0 && viewport.from <= stop) {
      for (const side of [-1, 1]) {
        const cursor = publishedTree.cursor(ignoreMounts);
        cursor.moveTo(viewport.from, side);
        do { if (nestedMarkdownHost.has(cursor.name) || cursor.tree?.prop(mountedProp)) return null; } while (cursor.parent());
      }
    }
  }
  // A prior pending result has already been clipped and mixed at this exact
  // boundary on this raw snapshot; only the length of its empty suffix changes.
  if (publishedStop != null)
    return {stop, tree: new Tree(documentType, publishedTree.children, publishedTree.positions, inputLength)};
  const containers = new Set(['', 'Document', 'Paragraph', 'Blockquote', 'BulletList', 'OrderedList', 'ListItem',
    'Table', 'TableHeader', 'TableRow', 'TableCell', 'FencedCode', 'IndentedCode', 'CodeText', 'HTMLBlock']);
  let safe = true;
  function copy(node, limit) {
    // The final outer result is read-only. Whole children of that result can
    // be retained, including fully completed mounts, without touching raw
    // Worker trees or asking a new MixedParse to mutate shared children.
    if (publishedTree && node.length <= limit) return node;
    if (publishedTree && node instanceof Tree && (node.prop(mountedProp) || nestedMarkdownHost.has(node.type.name))) {
      safe = false;
      return null;
    }
    const length = Math.min(node.length, limit);
    if (node instanceof TreeBuffer) {
      if (node.length <= limit) return new TreeBuffer(node.buffer.slice(), node.length, node.set);
      const source = node.buffer, target = [];
      function append(fromIndex, endIndex) {
        for (let i = fromIndex; i < endIndex;) {
          const [id, from, to, end] = source.subarray(i, i + 4);
          if (from >= length) break;
          if (to <= length) {
            const shift = target.length - i;
            for (let j = i; j < end; j += 4) target.push(source[j], source[j + 1], source[j + 2], source[j + 3] + shift);
          } else if (publishedTree && nestedMarkdownHost.has(node.set.types[id].name)) {
            safe = false;
            return;
          } else if (containers.has(node.set.types[id].name)) {
            const at = target.length; target.push(id, from, length, 0);
            append(i + 4, end); target[at + 3] = target.length;
          }
          i = end;
        }
      }
      append(0, source.length);
      return new TreeBuffer(new Uint16Array(target), length, node.set);
    }
    if (node.length > limit && !containers.has(node.type.name)) return null;
    const children = [], positions = [];
    for (let i = 0; i < node.children.length; i++) {
      if (node.positions[i] >= length) break;
      const child = copy(node.children[i], length - node.positions[i]);
      if (child) { children.push(child); positions.push(node.positions[i]); }
    }
    return new Tree(node.type, children, positions, length, node.length <= limit ? node.propValues : []);
  }
  const prefix = stop ? copy(publishedTree || first.tree, stop) : null;
  if (!safe) return null;
  return { stop, tree: new Tree(documentType, prefix?.children || [], prefix?.positions || [], inputLength) };
}

