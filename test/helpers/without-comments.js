'use strict';
/** JavaScript without its comments, line for line the same otherwise: strings, templates and regular expressions stay. */

/** After one of these a slash begins a regular expression, and doesn't divide. */
const BEFORE_REGEX = /(?:^|[(,=:[!&|?{};+\-*%~^<>\n]|\b(?:return|typeof|case|in|of|delete|void|throw|new|else|do|await|yield))\s*$/;

function withoutComments(source) {
  let out = '';
  let i = 0;
  const open = []; // of each template that is being read: how many braces are open in its ${ }
  const take = (n) => { out += source.slice(i, i + n); i += n; };
  const quoted = (end) => {
    take(1);
    while (i < source.length && source[i] !== end && source[i] !== '\n') take(source[i] === '\\' ? 2 : 1);
    take(1);
  };
  const template = () => { // from after ` or after the } of a ${ }
    while (i < source.length) {
      if (source[i] === '`') { take(1); return; }
      if (source.startsWith('${', i)) { take(2); open.push(0); return; }
      take(source[i] === '\\' ? 2 : 1);
    }
  };
  const regex = () => {
    let isClass = false;
    take(1);
    while (i < source.length && source[i] !== '\n' && (isClass || source[i] !== '/')) {
      if (source[i] === '[') isClass = true;
      if (source[i] === ']') isClass = false;
      take(source[i] === '\\' ? 2 : 1);
    }
    take(1);
  };
  while (i < source.length) {
    const c = source[i];
    if (source.startsWith('//', i) || (i === 0 && source.startsWith('#!'))) {
      while (i < source.length && source[i] !== '\n') i += 1;
    } else if (source.startsWith('/*', i)) {
      const end = source.indexOf('*/', i + 2);
      out += source.slice(i, end < 0 ? source.length : end).replace(/[^\n]/g, '');
      i = end < 0 ? source.length : end + 2;
    } else if (c === '\'' || c === '"') quoted(c);
    else if (c === '`') { take(1); template(); } else if (c === '/' && BEFORE_REGEX.test(out.slice(-40))) regex();
    else {
      take(1);
      if (open.length && c === '{') open[open.length - 1] += 1;
      if (open.length && c === '}') {
        if (open[open.length - 1] === 0) { open.pop(); template(); } else open[open.length - 1] -= 1;
      }
    }
  }
  return out;
}

module.exports = { withoutComments };
