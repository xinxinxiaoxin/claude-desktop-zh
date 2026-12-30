import jsTokens from './vendor/js-tokens.mjs';

const trivia = new Set(['WhiteSpace', 'LineTerminatorSequence', 'SingleLineComment', 'MultiLineComment', 'HashbangComment']);
const identifier = token => token?.type === 'IdentifierName' && /^[$A-Z_a-z][$\w]*$/.test(token.value);
const unsupported = () => new Error('Unsupported language-store export. No snippet generated.');

function namedExportList(next, symbol) {
  const aliases = [];
  let token = next();
  while (token?.value !== '}') {
    if (!identifier(token)) throw unsupported();
    const local = token.value;
    let exported = local;
    token = next();
    if (token?.value === 'as') {
      token = next();
      if (!identifier(token)) throw unsupported();
      exported = token.value;
      token = next();
    }
    if (local === symbol) aliases.push(exported);
    if (token?.value === '}') break;
    if (token?.value !== ',') throw unsupported();
    token = next();
  }
  return aliases;
}

// Stream through the module, retaining only the delimiters and candidate aliases.
export function localNamedExport(source, symbol) {
  if (typeof symbol !== 'string' || !/^[$A-Z_a-z][$\w]*$/.test(symbol)) throw unsupported();
  const tokens = jsTokens(source);
  function next() {
    let token;
    do { token = tokens.next().value; } while (token && trivia.has(token.type) && token.closed !== false);
    if (token?.type === 'Invalid' || token?.closed === false) throw unsupported();
    return token;
  }
  const stack = [], aliases = new Set();
  const pairs = { '(': ')', '[': ']', '{': '}' };
  let token = next();
  while (token) {
    if (!stack.length && token.type === 'IdentifierName' && token.value === 'export') {
      token = next();
      if (token?.value === '{') {
        const names = namedExportList(next, symbol);
        token = next();
        if (token?.value !== 'from') for (const name of names) aliases.add(name);
      }
      continue;
    }
    if (token.type === 'TemplateHead') stack.push('template');
    else if (token.type === 'TemplateMiddle') {
      if (stack.at(-1) !== 'template') throw unsupported();
    } else if (token.type === 'TemplateTail') {
      if (stack.pop() !== 'template') throw unsupported();
    } else if (token.type === 'Punctuator') {
      if (pairs[token.value]) stack.push(pairs[token.value]);
      else if ([')', ']', '}'].includes(token.value) && stack.pop() !== token.value) throw unsupported();
    }
    token = next();
  }
  if (stack.length !== 0 || aliases.size !== 1) throw unsupported();
  return [...aliases][0];
}
