// Shared by the CookAIe Worker and the app: turn a store's data into small changes and apply them.
// A path is a list of steps. A step is an object key, or "#key=value" for an item in a list of records
// (records are matched by id, no or t), so two phones editing different items never collide.
export const SYNC_SKIP = ["account", "print"];
const KEYS = ["id", "no", "t"];
const isObj = v => v && typeof v === "object" && !Array.isArray(v);
// a small timestamped record (a count, a waste line) changes as one value, so a clash shows once
const atomic = v => isObj(v) && "t" in v && Object.values(v).every(x => x === null || typeof x !== "object");
export const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function keyOf(arr) {
  if (!Array.isArray(arr)) return null;
  if (!arr.length) return "";
  for (const k of KEYS) {
    if (!arr.every(e => isObj(e) && e[k] != null && e[k] !== "")) continue;
    const ids = arr.map(e => String(e[k]));
    if (new Set(ids).size === ids.length) return k;
  }
  return null;
}
function listKey(a, b) {
  const ka = keyOf(a), kb = keyOf(b);
  if (ka === null || kb === null) return null;
  if (ka === "" && kb === "") return null;
  if (ka === "") return kb;
  if (kb === "") return ka;
  return ka === kb ? ka : null;
}
export function diffData(base, cur, path = [], out = []) {
  if (same(base, cur)) return out;
  if (isObj(base) && isObj(cur) && !(atomic(base) && atomic(cur))) {
    for (const k of new Set([...Object.keys(base), ...Object.keys(cur)])) {
      if (!path.length && SYNC_SKIP.includes(k)) continue;
      if (!(k in cur)) out.push({ p: [...path, k], d: 1, o: base[k] });
      else if (!(k in base)) out.push({ p: [...path, k], v: cur[k] });
      else diffData(base[k], cur[k], [...path, k], out);
    }
    return out;
  }
  const lk = listKey(base, cur);
  if (lk) {
    const bm = new Map(base.map(e => [String(e[lk]), e])), cm = new Map(cur.map(e => [String(e[lk]), e]));
    for (const [id, e] of bm) if (!cm.has(id)) out.push({ p: [...path, `#${lk}=${id}`], d: 1, o: e });
    for (const [id, e] of cm) {
      const step = `#${lk}=${id}`;
      if (!bm.has(id)) out.push({ p: [...path, step], v: e, at: cur.indexOf(e) });
      else diffData(bm.get(id), e, [...path, step], out);
    }
    return out;
  }
  out.push({ p: path, v: cur, o: base });
  return out;
}
function stepIn(node, step) {
  if (typeof step === "string" && step[0] === "#" && Array.isArray(node)) {
    const i = step.indexOf("="), k = step.slice(1, i), v = step.slice(i + 1);
    return { list: true, k, v, idx: node.findIndex(e => isObj(e) && String(e[k]) === v) };
  }
  return { list: false };
}
export function getPath(doc, p) {
  let n = doc;
  for (const s of p) {
    if (n == null) return undefined;
    const st = stepIn(n, s);
    n = st.list ? (st.idx < 0 ? undefined : n[st.idx]) : n[s];
  }
  return n;
}
export function applyChange(doc, c) {
  const p = c.p;
  if (!p.length) return c.d ? {} : c.v;
  let n = doc;
  for (let i = 0; i < p.length - 1; i++) {
    const s = p[i], st = stepIn(n, s);
    if (st.list) { if (st.idx < 0) return doc; n = n[st.idx]; continue; }
    if (n[s] == null || typeof n[s] !== "object") {
      const nx = p[i + 1];
      n[s] = typeof nx === "string" && nx[0] === "#" ? [] : {};
    }
    n = n[s];
  }
  const last = p[p.length - 1], st = stepIn(n, last);
  if (st.list) {
    if (c.d) { if (st.idx >= 0) n.splice(st.idx, 1); }
    else if (st.idx >= 0) n[st.idx] = c.v;
    else if (Number.isInteger(c.at) && c.at >= 0 && c.at < n.length) n.splice(c.at, 0, c.v);
    else n.push(c.v);
  } else if (isObj(n) || Array.isArray(n)) {
    if (c.d) delete n[last]; else n[last] = c.v;
  }
  return doc;
}
