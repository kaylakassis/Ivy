// What is still served of a site's old "custom CSS".
//
// The builder no longer offers code, and the API no longer saves any
// (api/website/index.js only lets an owner clear it). Sites that saved CSS
// through the old editor keep their look, minus the parts that could turn
// a page on Ivy's own domain into something it is not:
//
//   - nothing that loads from another server (url(), image-set(), @import,
//     @font-face): no tracking of visitors, no outside stylesheet that can
//     change after the fact. The one exception is a Google Fonts @import,
//     the usual reason old sites had one.
//   - no text written by CSS (content:), so a form field cannot be given a
//     label the builder never showed the owner typing ("Password").
//   - no masking of what is typed (-webkit-text-security), so a plain text
//     box cannot be made to look like a password box.
//   - no escapes (backslashes are removed), so none of the above can be
//     spelled in a way this file does not recognise.
//
// Colours, spacing, sizes, fonts, layout, media queries and animations stay.
// Anything this cannot read is left out, never passed through.

const MAX_CSS = 32000;
const BLOCK_AT = /^@(?:media|supports|container|(?:-webkit-|-moz-)?keyframes)\b/i;
const GOOGLE_FONTS_IMPORT = /^@import\s+(?:url\(\s*)?(["']?)https:\/\/fonts\.googleapis\.com\/css2?\?[A-Za-z0-9:;,@&=+%._~|-]*\1\s*\)?$/i;
const BAD_PROP = /^(?:content|-webkit-text-security|text-security|behavior|-moz-binding)$/i;
// Any function that fetches, plus the two ways script once ran from CSS.
const BAD_VALUE = /(?:url|image-set|-webkit-image-set|image|cross-fade|-webkit-cross-fade|element|src|expression)\s*\(|javascript:|@import/i;

// Splits `text` at top-level `sep`, leaving quoted text and anything inside
// ( ) or [ ] alone. Returns null when quotes or brackets do not close, or
// close in the wrong order (a browser and this file would then disagree
// about where a declaration ends).
function splitTop(text, sep) {
  const out = [];
  let cur = '';
  let quote = null;
  const open = [];
  for (const ch of text) {
    if (quote) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '(' || ch === '[') {
      open.push(ch === '(' ? ')' : ']');
    } else if (ch === ')' || ch === ']') {
      if (open.pop() !== ch) return null;
    } else if (ch === sep && open.length === 0) {
      out.push(cur); cur = '';
      continue;
    }
    cur += ch;
  }
  if (quote || open.length) return null;
  out.push(cur);
  return out;
}

function cleanDeclarations(body) {
  const parts = splitTop(body, ';');
  if (!parts) return '';
  const kept = [];
  for (const part of parts) {
    const i = part.indexOf(':');
    if (i < 1) continue;
    const prop = part.slice(0, i).trim();
    const value = part.slice(i + 1).trim();
    if (!/^-{0,2}[a-zA-Z_][a-zA-Z0-9_-]*$/.test(prop) || !value) continue;
    if (BAD_PROP.test(prop) || BAD_VALUE.test(value) || /[{}]/.test(value)) continue;
    kept.push(`${prop}:${value}`);
  }
  return kept.join(';');
}

// Reads rules from css[start...] until the matching close brace (or the
// end, at the top level). Returns { out, next }.
function readRules(css, start, nested, level) {
  let out = '';
  let i = start;
  const n = css.length;
  while (i < n) {
    // Next statement: up to the first `{`, `;` or `}` outside quotes.
    let j = i;
    let quote = null;
    while (j < n) {
      const ch = css[j];
      if (quote) { if (ch === quote) quote = null; }
      else if (ch === '"' || ch === "'") quote = ch;
      else if (ch === '{' || ch === ';' || ch === '}') break;
      j++;
    }
    if (j >= n) break; // text with no block: dropped
    let head = css.slice(i, j).trim();
    // No markup in a selector or a query ("<" alone is a media range).
    if (/<[a-zA-Z/!?]/.test(head)) head = '';
    if (css[j] === '}') {
      if (nested) return { out, next: j + 1 };
      i = j + 1; continue; // stray close brace
    }
    if (css[j] === ';') {
      if (GOOGLE_FONTS_IMPORT.test(head) && !nested) out += `${head};`;
      i = j + 1; continue;
    }
    // css[j] === '{'
    if (head.startsWith('@')) {
      if (BLOCK_AT.test(head) && level < 4 && !/[;{}]/.test(head) && !BAD_VALUE.test(head)) {
        const inner = readRules(css, j + 1, true, level + 1);
        if (inner.out) out += `${head}{${inner.out}}`;
        i = inner.next;
      } else {
        i = skipBlock(css, j + 1);
      }
      continue;
    }
    const end = closeOf(css, j + 1);
    if (end < 0) break; // never closed: drop the rest
    const decls = cleanDeclarations(css.slice(j + 1, end));
    if (head && decls && !/[@;]/.test(head)) out += `${head}{${decls}}`;
    i = end + 1;
  }
  return { out, next: n };
}

// Index of the `}` that closes a declaration block opened just before
// `from` (declaration blocks do not nest), or -1.
function closeOf(css, from) {
  let quote = null;
  for (let k = from; k < css.length; k++) {
    const ch = css[k];
    if (quote) { if (ch === quote) quote = null; }
    else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '}') return k;
    else if (ch === '{') return -1;
  }
  return -1;
}

// Index just past a block (with anything nested in it) opened before `from`.
function skipBlock(css, from) {
  let depth = 1;
  let quote = null;
  for (let k = from; k < css.length; k++) {
    const ch = css[k];
    if (quote) { if (ch === quote) quote = null; }
    else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) return k + 1; }
  }
  return css.length;
}

export function safeLegacyCss(input) {
  if (typeof input !== 'string' || !input.trim()) return '';
  // Order matters: escapes go first so that nothing below can be spelled
  // around; line breaks become spaces because a browser ends a quoted
  // string at one and this file does not; comments go last so that none is
  // left for a browser to read differently.
  const css = input.slice(0, MAX_CSS)
    .replace(/\\/g, '')
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ')
    .replace(/\/\*[\s\S]*?(?:\*\/|$)/g, ' ')
    .replace(/\*\//g, ' ')
    .replace(/<\/?style/gi, '')
    .replace(/<!--|-->/g, ' ');
  return readRules(css, 0, false, 0).out;
}
