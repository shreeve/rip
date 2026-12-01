// The grammar LOCKSTEP check for own-line bare boolean flags: the
// TextMate grammar paints a line holding only a known HTML
// boolean-attribute name as an attribute, because the compiler sets
// that attribute on the ENCLOSING element. The compiler reads EVERY
// bare word on its own line that resolves to nothing as an attribute
// (a tag word and a component name keep their element readings, and
// an in-scope value its text reading); the grammar, blind to scope and
// to the tag tables, paints only the list it can be sure of. That list
// is DATA in rip.tmLanguage.json — nothing structural stops it drifting
// from the compiler's BOOLEAN_ATTRS — so this suite is the lockstep:
//
//   1. the grammar's alternation equals BOOLEAN_ATTRS minus `loop`
//      and `default` (those keywords claim the line at parse,
//      exactly as the compiler does), and
//   2. every painted name COMPILES as a flag of its enclosing element
//      through the real render DSL, in both faces, while an unlisted
//      word stays unpainted (the grammar guesses no identifier's
//      reading) and still compiles as an attribute.
import { describe, test, expect } from 'bun:test';
import { readFileSync } from 'fs';
import path from 'node:path';
import { compile } from '../../../../src/compiler.js';
import { BOOLEAN_ATTRS } from '../../../../src/dom.js';

const grammar = JSON.parse(readFileSync(
  path.resolve(import.meta.dir, '..', '..', 'syntaxes', 'rip.tmLanguage.json'), 'utf8'));

// The own-line flag rule, found by shape: a render-block pattern whose
// match anchors a line-start alternation followed by the end-of-line
// lookahead.
const renderBlock = grammar.patterns.find((p) =>
  typeof p.begin === 'string' && p.begin.includes('(render)'));
const flagRule = renderBlock.patterns.find((p) =>
  typeof p.match === 'string' && p.match.includes('disabled|'));
const symbolRule = grammar.patterns.find((p) =>
  p.name === 'constant.other.symbol.rip');
const maybeDammitRule = grammar.patterns.find((p) =>
  p.name === 'keyword.control.await.rip' && p.match?.startsWith('\\?!'));
const controlRule = grammar.patterns.find((p) =>
  p.name === 'keyword.control.rip' && p.match?.includes('finally'));
const vimSyntax = readFileSync(
  path.resolve(import.meta.dir, '..', '..', '..', 'vim', 'syntax', 'rip.vim'), 'utf8');
const readonlyRule = grammar.patterns.find((p) =>
  typeof p.match === 'string' && p.match.endsWith('(=!)'));
const tagRule = renderBlock.patterns.find((p) =>
  typeof p.begin === 'string' && p.begin.includes('|wbr)'));
const ownLineAttrRule = renderBlock.patterns.find((p) =>
  typeof p.match === 'string' && p.match.includes('|<=>'));

describe('own-line bare-flag lockstep (grammar ⇄ compiler)', () => {
  test('the grammar alternation is BOOLEAN_ATTRS minus the parse-reserved words', () => {
    const painted = flagRule.match.match(/\((\w+(?:\|\w+)+)\)/)[1].split('|');
    const expected = [...BOOLEAN_ATTRS].filter((n) => n !== 'loop' && n !== 'default');
    expect(painted.toSorted()).toEqual(expected.toSorted());
  });

  test('every painted name compiles as a flag of the enclosing element, both faces', () => {
    const re = new RegExp(flagRule.match);
    const painted = flagRule.match.match(/\((\w+(?:\|\w+)+)\)/)[1].split('|');
    for (const name of painted) {
      expect(`      ${name}`).toMatch(re);
      for (const face of ['js', 'ts']) {
        const { code } = compile(`P = component\n  render\n    div\n      ${name}\n`,
          { runtimeDelivery: 'none', face });
        expect(code).toContain(`setAttribute('${name}', '')`);
        expect(code).not.toContain(`createElement('${name}')`);
      }
    }
  });

  test('an unlisted bare word stays unpainted and is still an attribute of its element', () => {
    const re = new RegExp(flagRule.match);
    expect('      spacer').not.toMatch(re);
    expect('      readOnly').not.toMatch(re);        // one spelling: the grammar paints the attribute's own
    expect('      disabled: busy').not.toMatch(re); // the colon form is the key rule's
    for (const word of ['spacer', 'readOnly']) {
      const { code } = compile(`P = component\n  render\n    div\n      ${word}\n`,
        { runtimeDelivery: 'none' });
      expect(code).toContain(`setAttribute('${word}', '')`);
      expect(code).not.toContain(`createElement('${word}')`);
    }
  });
});

describe('symbol-literal lockstep (grammar ⇄ compiler)', () => {
  test('dotted and hyphenated names paint and compile as one symbol', () => {
    const re = new RegExp(symbolRule.match);
    for (const name of [':steve.shreeve-usa', ':one.two.three-four.five']) {
      expect(name.match(re)?.[0]).toBe(name);
      expect(compile(name, { runtimeDelivery: 'none' }).code)
        .toContain(`Symbol.for("${name.slice(1)}")`);
    }
  });
});

describe('maybe dammit lockstep (editor grammars ⇄ compiler)', () => {
  // The first rule whose pattern matches AT the start of `source` is the
  // one TextMate applies there, so rule ORDER decides what `?!` paints as.
  const firstRuleAt = (source) => grammar.patterns.find((p) =>
    typeof p.match === 'string' && new RegExp(`^(?:${p.match})`).test(source));

  test('TextMate paints every ?! in dammit\'s own scope, bare or with arguments', () => {
    // Dammit's bang sits behind a value, so its rule is the first one
    // that matches the `!` of `f!`.
    const dammitRule = grammar.patterns.find((p) =>
      typeof p.match === 'string' && new RegExp(p.match).exec('f!')?.index === 1);
    expect(dammitRule.name).toBe('keyword.control.await.rip');
    for (const tail of ['', '()', '(arg)', ' arg', ' 42', ' {ok: true}', ' [1]', ' ?? fallback', '\nnext', '.answer']) {
      const rule = firstRuleAt(`?!${tail}`);
      // Not the existence `?`, the nullish `??`, or the optional `?.`
      // rule, each of which also matches a leading `?`.
      expect(rule).toBe(maybeDammitRule);
      expect(rule.name).toBe(dammitRule.name);
    }
    expect(grammar.patterns.filter((p) => typeof p.match === 'string' && p.match.startsWith('\\?!'))).toHaveLength(1);
    expect(JSON.stringify(grammar)).not.toContain('operator.presence');
  });

  test('the TextMate scope agrees with emitted meaning', () => {
    expect(compile('fn?!', { runtimeDelivery: 'none' }).code)
      .toBe('await fn?.();');
    expect(compile('fn?!()', { runtimeDelivery: 'none' }).code)
      .toBe('await fn?.();');
    expect(compile('fn?! arg', { runtimeDelivery: 'none' }).code)
      .toBe('await fn?.(arg);');
  });

  test('Vim recognizes ?! as one special operator token', () => {
    expect(vimSyntax).toContain('syn match  ripOperator      /?!\\|??\\|?\\./');
  });

  test('Vim paints the callee of maybe dammit the way it paints dammit\'s', () => {
    const rules = vimSyntax.split('\n').filter((line) => line.startsWith('syn match  ripDammitCall'));
    expect(rules.some((line) => line.includes('\\ze!=\\@!/'))).toBe(true);
    expect(rules.some((line) => line.includes('\\ze?!/'))).toBe(true);
  });
});

describe('inline try/finally lockstep (editor grammars ⇄ compiler)', () => {
  const source = 'try fsyncSync(directory) finally closeSync(directory)';

  test('TextMate paints both clause words and the source compiles', () => {
    const re = new RegExp(controlRule.match, 'g');
    expect([...source.matchAll(re)].map((match) => match[0]))
      .toEqual(['try', 'finally']);
    expect(compile(source, { runtimeDelivery: 'none' }).code)
      .toBe('try {\n  fsyncSync(directory);\n} finally {\n  closeSync(directory);\n}');
  });

  test('Vim carries both clause words in its control-keyword group', () => {
    expect(vimSyntax).toMatch(/syn keyword ripKeyword\s+try catch finally/);
  });
});


describe('void readonly definition lockstep (editor grammars ⇄ compiler)', () => {
  const source = 'wipe! =! -> 1';

  test('TextMate names the constant, scopes the bang as the void marker, and the source compiles void', () => {
    const match = new RegExp(readonlyRule.match).exec(source);
    expect(match.slice(1)).toEqual(['wipe', '!', '=!']);
    expect(readonlyRule.captures['1'].name).toBe('variable.other.constant.rip');
    expect(readonlyRule.captures['2'].name).toBe('storage.modifier.rip');
    expect(readonlyRule.captures['3'].name).toBe('keyword.operator.assignment.readonly.rip');
    expect(compile(source, { runtimeDelivery: 'none' }).code)
      .toBe('const wipe = (function() {\n  1;\n  return;\n});');
  });

  test('a plain readonly binding leaves the void-marker capture empty', () => {
    expect(new RegExp(readonlyRule.match).exec('limit =! 100').slice(1))
      .toEqual(['limit', undefined, '=!']);
  });

  test('Vim admits the bang between the constant name and the glyph', () => {
    expect(vimSyntax).toMatch(/syn match\s+ripReadonlyName\s+\/\^\\s\*\\zs\[a-zA-Z_\$\]\[a-zA-Z0-9_\$\]\*\\ze!\\\?/);
  });
});

describe('hyphenated attribute lockstep (grammar ⇄ compiler)', () => {
  const tagRe = new RegExp(tagRule.begin);
  const attrRe = new RegExp(ownLineAttrRule.match);

  test('a tag word heading a hyphenated attribute is the attribute, not an element', () => {
    for (const [line, name] of [['      data-side: side', 'data-side'], ['      text-anchor: middle', 'text-anchor']]) {
      expect(line).not.toMatch(tagRe);
      expect(attrRe.exec(line)[1]).toBe(name);
      const { code } = compile(`P = component\n  render\n    div\n      ${line.trim()}\n`,
        { runtimeDelivery: 'none' });
      expect(code).toContain(`setAttribute('${name}', __v)`);
      expect(code).not.toContain(`createElement('${name.split('-')[0]}')`);
    }
  });

  test('the same word alone on its line is still the element', () => {
    expect(tagRe.exec('      data')[1]).toBe('data');
    expect('      data').not.toMatch(attrRe);
    expect(compile('P = component\n  render\n    div\n      data\n', { runtimeDelivery: 'none' }).code)
      .toContain("createElement('data')");
  });
});


describe('word-shaped operator lockstep (editor grammars)', () => {
  const operatorRule = grammar.patterns.find((p) =>
    typeof p.match === 'string' && p.match.includes('(is|isnt)'));
  const hljs = readFileSync(
    path.resolve(import.meta.dir, '..', '..', '..', 'highlight', 'hljs-rip.js'), 'utf8');

  test('TextMate gives each word operator its symbol scope and wordlike, so it never reads as an identifier', () => {
    expect(operatorRule.captures['6'].name)
      .toBe('keyword.operator.comparison.rip keyword.operator.wordlike.rip');
    expect(operatorRule.captures['7'].name)
      .toBe('keyword.operator.logical.rip keyword.operator.wordlike.rip');
    for (const [source, slot] of [['is', 6], ['isnt', 6], ['and', 7], ['or', 7], ['not', 7]]) {
      const match = new RegExp(operatorRule.match).exec(source);
      expect(match[slot]).toBe(source);
    }
  });

  test('Vim and highlight.js class the five words as keywords', () => {
    expect(vimSyntax).toMatch(/syn keyword ripKeyword\s+and or not is isnt/);
    expect(hljs).toMatch(/'and', 'or', 'not', 'is', 'isnt'/);
  });
});

describe('class-member visibility lockstep (editor grammars ⇄ compiler)', () => {
  const privateRule = grammar.patterns.find((p) =>
    typeof p.match === 'string' && p.match.startsWith('\\b(private)'));
  const re = new RegExp(privateRule.match);
  const hljs = readFileSync(
    path.resolve(import.meta.dir, '..', '..', '..', 'highlight', 'hljs-rip.js'), 'utf8');

  test('TextMate scopes the modifier before every member head, and the compiler erases it from the JS twin alone', () => {
    expect(privateRule.captures['1'].name).toBe('storage.modifier.rip');
    const members = ['helper: (x) -> x', 'def @make(a)\n    a', 'count: number = 0', '@count = 0', '"data-x" = 1'];
    for (const member of members) {
      expect(re.exec(`  private ${member}`)?.[1]).toBe('private');
      const src = `class A\n  private ${member}\n`;
      const plain = compile(src.replace('private ', ''), { runtimeDelivery: 'none' }).code;
      expect(compile(src, { runtimeDelivery: 'none' }).code).toBe(plain);
      expect(compile(src, { runtimeDelivery: 'none', face: 'ts' }).code).toContain('private ');
    }
  });

  test('a key or a member spelled private is not the modifier', () => {
    expect('  private: 1').not.toMatch(re);
    expect('x.private').not.toMatch(re);
    expect(compile('o = { private: 1 }\no.private\n', { runtimeDelivery: 'none' }).code)
      .toBe('let o = {private: 1};\no.private;');
  });

  test('Vim and highlight.js carry the modifier', () => {
    expect(vimSyntax).toMatch(/syn match\s+ripKeyword\s+\/\\<private\\ze/);
    expect(hljs).toMatch(/'schema', 'private'/);
  });
});

describe('construction keyword lockstep (editor grammars ⇄ compiler)', () => {
  const constructionRule = grammar.patterns.find((p) =>
    typeof p.match === 'string' && p.match.startsWith('(\\.)(new)'));
  const re = new RegExp(constructionRule.match);
  const hljs = readFileSync(
    path.resolve(import.meta.dir, '..', '..', '..', 'highlight', 'hljs-rip.js'), 'utf8');

  test('TextMate scopes a called `.new` and never a bare property read', () => {
    expect(constructionRule.captures['2'].name).toBe('keyword.operator.new.rip');
    for (const called of ['X.new(1)', 'X.new!', 'X.new!(1)', 'X.new n', 'X.new 1, 2']) expect(called).toMatch(re);
    for (const read of ['obj.new', 'obj.new and x', 'obj.new = 1', 'obj.new.x']) expect(read).not.toMatch(re);
    expect(compile('x = X.new n\ny = obj.new\n', { runtimeDelivery: 'none' }).code).toBe('let x = new X(n);\nlet y = obj.new;');
  });

  test('a bare `new` is no operator keyword, because the compiler rejects it', () => {
    const operatorRule = grammar.patterns.find((p) =>
      typeof p.match === 'string' && p.match.includes('(is|isnt)'));
    expect(operatorRule.match).not.toContain('new');
    expect(() => compile('x = new X(1)\n')).toThrow('construction is spelled `X.new(…)`');
  });

  test('Vim and highlight.js keep `new` for `.new` and `new.target` alone', () => {
    expect(vimSyntax).toMatch(/syn keyword ripKeyword\s+delete typeof instanceof super\n/);
    expect(vimSyntax).toContain('syn match  ripKeyword       /\\.\\zsnew\\>');
    expect(vimSyntax).toContain('syn match  ripKeyword       /\\<new\\ze\\.target\\>/');
    expect(hljs).toMatch(/'delete', 'typeof', 'instanceof', 'super',/);
    expect(hljs).toContain('const CONSTRUCTION = {');
    expect(hljs).toContain('const NEW_TARGET = {');
  });
});

describe('__DATA__ marker lockstep (editor grammars ⇄ compiler)', () => {
  const hljs = readFileSync(
    path.resolve(import.meta.dir, '..', '..', '..', 'highlight', 'hljs-rip.js'), 'utf8');
  const dataRule = grammar.patterns.find((p) => typeof p.begin === 'string' && p.begin.includes('__DATA__'));

  test('each grammar opens the section on a line that is exactly the marker, CRLF included, to the end of the file', () => {
    expect(grammar.patterns.find((p) => typeof p.begin === 'string')).toBe(dataRule);
    expect(dataRule.begin).toBe('^(__DATA__)\\r?$');
    expect(dataRule.end).toBe('(?!)');
    expect(vimSyntax).toContain('start=/^__DATA__\\r\\=$/ end=/\\%$/');
    expect(hljs).toContain('begin: /^__DATA__(?=\\r?$)/m,');
    expect(hljs).toMatch(/const CODE = \[\n\s+DATA_SECTION,/);
    expect(hljs).toContain('contains: [RENDER, ...CODE],');
  });

  test('the compiler reads the same marker: LF or CRLF, column 0, nothing else on the line', () => {
    const run = (src) => compile(src, { runtimeDelivery: 'none' }).code;
    expect(run('p DATA\n__DATA__\na\n')).toContain('return "a";');
    expect(run('p DATA\r\n__DATA__\r\na\r\n')).toContain('return "a";');
    expect(run('if a\n  __DATA__\n')).not.toContain('__data__');
    expect(run('__DATA__ = 1\n')).not.toContain('__data__');
  });
});

// The constructs below once bled past their own end in the TextMate
// grammar: a comment, regex or block swallowed the code after it. Each
// pin reads the rule that owns the construct and holds it to the line the
// compiler draws.
const ruleWith = (key, needle) => (function find(list) {
  for (const p of list ?? []) {
    if (typeof p[key] === 'string' && p[key].includes(needle)) return p;
    const hit = find(p.patterns);
    if (hit) return hit;
  }
})([...grammar.patterns, ...Object.values(grammar.repository)]);
const run = (src) => compile(src, { runtimeDelivery: 'none' }).code;

// The lines a block covers: it opens on the first line `begin` matches and
// closes before the first later line `end` matches at column 0, `\1` bound
// to the indent the begin captured, the TextMate way.
const blockLines = (rule, src) => {
  const lines = src.split('\n');
  const head = lines.findIndex((line) => new RegExp(rule.begin).test(line));
  const end = new RegExp(rule.end.replace('\\1', new RegExp(rule.begin).exec(lines[head])[1]));
  let last = head + 1;
  while (last < lines.length && !end.test(lines[last])) last++;
  return lines.slice(head, last);
};

describe('heregex lockstep (editor grammars ⇄ compiler)', () => {
  const heregex = grammar.repository['regexp-heregex'];
  const comment = heregex.patterns.find((p) => p.name === 'comment.line.number-sign.rip');

  test('only a # after unescaped whitespace comments; a tight or escaped one is pattern text', () => {
    const re = new RegExp(comment.match);
    expect(re.test('(a#b)///')).toBe(false);
    expect(re.test('Issue\\ #(\\d+)///')).toBe(false);
    expect(re.exec('  a # note (')?.[0]).toBe('# note (');
    expect(re.exec('# at the line start')?.[0]).toBe('# at the line start');
    expect(re.test('  #{tail}')).toBe(false);
    expect(run('r = ///(a#b)///\nx = 1\n')).toBe('let r = /(a#b)/;\nlet x = 1;');
    expect(run('r = ///Issue\\ #(\\d+)///\nx = 1\n')).toBe('let r = /Issue\\ #(\\d+)/;\nlet x = 1;');
  });

  test('only #{ interpolates; ${ is pattern text', () => {
    expect(heregex.patterns[0]).toEqual({ include: '#interpolation_hash' });
    expect(JSON.stringify(heregex)).not.toContain('#interpolated_rip');
    expect(grammar.repository.interpolation_hash.begin).toBe('\\#\\{');
    expect(run('r = ///a ${x} #{y}///\n')).toBe('let r = RegExp(`a\\${x}${y}`);');
  });

  test('Vim and highlight.js scope the same comment and interpolation', () => {
    expect(vimSyntax).toContain('contains=ripHeregexInterp,ripHeregexComment,ripEscape');
    expect(vimSyntax).toContain('syn match  ripHeregexComment /\\%(^\\|^\\s\\|[^\\\\]\\s\\)\\@<=#\\%({\\)\\@!.*$/');
    const hljs = readFileSync(path.resolve(import.meta.dir, '..', '..', '..', 'highlight', 'hljs-rip.js'), 'utf8');
    expect(hljs).toContain('hljs.COMMENT(/(?<=^|^\\s|[^\\\\]\\s)#(?!\\{)/, /$/)');
  });
});

describe('block comment lockstep (editor grammars ⇄ compiler)', () => {
  const block = grammar.patterns.find((p) => p.name === 'comment.block.rip');

  test('### opens a block only at the start of its line; mid-line it is a line comment', () => {
    const re = new RegExp(block.begin);
    expect(re.test('x = 1 ### note')).toBe(false);
    expect(re.test('  ### a block')).toBe(true);
    expect(re.test('#### banner')).toBe(false);
    expect(run('x = 1 ### note\ny = 2\n')).toBe('let x = 1;\nlet y = 2;');
  });

  test('no block-comment toggle: VS Code would wrap a selection mid-line, where ### is a line comment', () => {
    const config = JSON.parse(readFileSync(path.resolve(import.meta.dir, '..', '..', 'language-configuration.json'), 'utf8'));
    expect(config.comments).toEqual({ lineComment: '#' });
  });
});

describe('regex-or-division lockstep (editor grammars ⇄ compiler)', () => {
  const regex = grammar.patterns.find((p) => p.name === 'string.regexp.rip');
  // Where the first regex on the line opens (-1: none). The rule is one
  // match, so a regex ends at its closing slash and never leaves its line.
  const opens = (line) => line.search(new RegExp(regex.match));

  test('a regex is a single-line match whose body is tokenized inside its capture', () => {
    expect(regex.begin).toBeUndefined();
    expect(regex.captures['2']).toEqual({ patterns: [{ include: '#regexp' }] });
    expect(new RegExp(regex.match).exec('q = /a(b/ + 1')?.[0]).toBe('/a(b/');
  });

  test('a regex opens after an operator, a call head or an open paren, whatever follows it', () => {
    expect(opens('ok = s =~ /^\\d+$/ then 1')).toBe(10);
    expect(opens('x = /a#b/ unless q')).toBe(4);
    expect(opens("v.replace(/  +/g, ' ')")).toBe(10);
    expect(opens('m = text.match /ab+c/g')).toBe(15);
    expect(opens('q = /[/]x/.test(y)')).toBe(4);
    expect(opens('q = / "/')).toBe(4);
    expect(run('q = / "/\n')).toBe('let q = / "/;');
    expect(run('ok = s =~ /^\\d+$/ then 1\n')).toContain('/^\\d+$/');
  });

  test('a slash tight after a value, or spaced on both sides, divides', () => {
    for (const line of ['z = [w / @unit, h / @unit]', 'fm / 100}/x', 'r = a / b / c', 'r = a/b/c', 'a /= 2; b /= 3', 'f(x)/2 + g/3', 'half = count!/2 + f(a/b)']) {
      expect(opens(line)).toBe(-1);
    }
    expect(run('r = a / b / c\n')).toBe('let r = (a / b) / c;');
    expect(run('half = count!/2 + f(a/b)\n')).toBe('let half = (await count() / 2) + f(a / b);');
  });

  test('Vim and highlight.js open a regex at the same slashes', () => {
    expect(vimSyntax).toContain('start=+[A-Za-z0-9_$)\\]}@]\\@<!\\%([A-Za-z0-9_$)\\]][!?]\\)\\@<!\\%(\\%([A-Za-z0-9_$)\\]}@\'"]\\s\\)\\@<=/\\%([/*+?]\\|=\\=\\s\\)\\@!\\|\\%([A-Za-z0-9_$)\\]}@\'"]\\s\\)\\@<!\\s\\@<=/[/*+?]\\@!\\|\\s\\@<!/[/*+?]\\@!\\)+ skip=+\\\\.\\|\\[\\%(\\\\.\\|[^]\\\\]\\)*\\]+');
    const hljs = readFileSync(path.resolve(import.meta.dir, '..', '..', '..', 'highlight', 'hljs-rip.js'), 'utf8');
    expect(hljs).toContain('begin: /(?<![\\w$)\\]}@])(?<![\\w$)\\]][!?])(?:(?<=[\\w$)\\]}@\'"]\\s)\\/(?![/*+?]|=?\\s)|(?<![\\w$)\\]}@\'"]\\s)(?<=\\s)\\/(?![/*+?])|(?<!\\s)\\/(?![/*+?]))');
  });
});

describe('declaration block extent (grammar ⇄ compiler)', () => {
  test('a type or interface declared in a function ends with that function body\'s next line', () => {
    const type = ruleWith('begin', '(type)\\s+');
    const iface = ruleWith('begin', '(interface)\\s+');
    expect(blockLines(type, 'f = ->\n  type Local = { a: number }\n  x = 1\n  x\ny = 2')).toEqual(['  type Local = { a: number }']);
    expect(blockLines(iface, 'g = ->\n  interface P\n    a: number\n\n  x = 1')).toEqual(['  interface P', '    a: number', '']);
    expect(new RegExp(type.begin).exec('export type Id = string').slice(2)).toEqual(['export', 'type', 'Id']);
    expect(run('f = ->\n  type Local = { a: number }\n  x = 1\n  x\n')).toContain('x = 1;');
  });

  test('a schema body runs while its lines indent deeper; a value named schema closes at once', () => {
    const schema = ruleWith('begin', '\\b(schema)\\b[ \\t]*(:[a-z][A-Za-z0-9_]*)?[ \\t]*$');
    expect(blockLines(schema, '  User = schema :model\n    name! string\n  row = User.find! 7')).toEqual(['  User = schema :model', '    name! string']);
    expect(blockLines(schema, 'g = ->\n  expected = schema\n  if ok\n    z = 1')).toEqual(['  expected = schema']);
    expect(new RegExp(schema.begin).test('  # about the schema')).toBe(false);
    expect(run('schema = [1]\nexpected = schema\nif expected\n  z = 1\n')).toContain('let expected = schema;');
  });
});

describe('embedded Rip ends with its host (injection grammars)', () => {
  const injection = (name) => JSON.parse(readFileSync(path.resolve(import.meta.dir, '..', '..', 'syntaxes', name), 'utf8'));

  test('a __DATA__ section ends at the host\'s closer, claimed ahead of the source.rip include', () => {
    for (const [file, closer] of [['rip-html-injection.tmLanguage.json', '</script>'], ['rip-markdown-injection.tmLanguage.json', '```']]) {
      const host = injection(file);
      const body = host.repository['rip-script-block']?.patterns[0] ?? host.repository['rip-fenced-block'];
      expect(body.patterns).toEqual([{ include: '#data-section' }, { include: 'source.rip' }]);
      const data = host.repository['data-section'];
      expect(data.begin).toBe(ruleWith('begin', '__DATA__').begin);
      expect(new RegExp(data.end).test(closer)).toBe(true);
      expect(new RegExp(data.end).test('raw text')).toBe(false);
    }
  });
});

describe('render id lockstep (editor grammars ⇄ compiler)', () => {
  const id = grammar.repository['render-prop-id'];
  const implicitDiv = ruleWith('comment', 'Implicit div with CSS class shorthand');

  test('a tight #name glued to the line\'s tag or class chain, or heading the line, is the element id', () => {
    expect(new RegExp(id.match).exec('div#main.card "x"')?.slice(1)).toEqual(['#', 'main']);
    expect(new RegExp(id.match).test('p "z" # trailing')).toBe(false);
    expect(new RegExp(implicitDiv.begin).exec('    #sidebar')?.slice(1, 3)).toEqual(['#', 'sidebar']);
    expect(new RegExp(implicitDiv.begin).exec('    # a comment')).toBeNull();
    const code = run('A = component\n  render\n    div#main.card "x"\n    #sidebar\n      span "y"\n    # a comment\n');
    expect(code).toContain("id = 'main'");
    expect(code).toContain("id = 'sidebar'");
  });

  test('every render-line context claims the id before $self\'s comment rule', () => {
    const render = grammar.patterns.find((p) => typeof p.begin === 'string' && p.begin.includes('(render)'));
    const contexts = render.patterns.filter((p) => p.patterns?.some((q) => q.include === '#render-prop-class'));
    expect(contexts).toHaveLength(3);
    for (const context of contexts) {
      const includes = context.patterns.map((q) => q.include);
      expect(includes.indexOf('#render-prop-id')).toBeGreaterThanOrEqual(0);
      expect(includes.indexOf('#render-prop-id')).toBeLessThan(includes.indexOf('$self'));
    }
  });

  test('Vim and highlight.js carry the render id', () => {
    expect(vimSyntax).toContain('syn match  ripRenderId');
    const hljs = readFileSync(path.resolve(import.meta.dir, '..', '..', '..', 'highlight', 'hljs-rip.js'), 'utf8');
    expect(hljs).toContain('contains: [RENDER_ID, ...CODE],');
  });
});

describe('retired spellings stay retired (editor grammars ⇄ compiler)', () => {
  test('a backtick is a template-literal type, never embedded JavaScript', () => {
    const backtick = grammar.patterns.find((p) => p.name === 'string.template.rip');
    expect(new RegExp(backtick.match).exec('type Px = `${number}px`')?.[2]).toBe('${number}px');
    expect(JSON.stringify(grammar)).not.toContain('source.js');
    expect(() => compile('f = `1+2`\n')).toThrow('a backtick opens a template literal type');
  });

  test('`!?` is no operator: `a!?` is the dammit bang, then existence', () => {
    expect(grammar.patterns.some((p) => p.match === '!\\?')).toBe(false);
    const dammit = grammar.patterns.find((p) => p.name === 'keyword.control.await.rip' && p.match?.startsWith('(?<='));
    expect(new RegExp(dammit.match).exec('y = a!?')?.index).toBe(5);
    expect(run('y = a!?\n')).toBe('let y = await a() != null;');
  });
});
