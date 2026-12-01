// highlight.js language definition for Rip

export default function(hljs) {
  const KEYWORDS = [
    // Control flow. `then` / `else` are also the loose `and` / `or`
    // below assignment (`x = get() else fallback()`); one word, one
    // color, as in the editor grammars.
    'if', 'else', 'unless', 'then', 'switch', 'when',
    'for', 'while', 'until', 'loop', 'do',
    'return', 'break', 'continue', 'throw',
    'try', 'catch', 'finally',
    'yield', 'await',
    // Modules
    'import', 'export', 'from', 'default',
    // Operators as keywords
    'delete', 'typeof', 'instanceof', 'super',
    'and', 'or', 'not', 'is', 'isnt',
    // Declarations
    'class', 'def', 'interface', 'type', 'extends', 'own', 'schema', 'private',
    // Iteration
    'in', 'of', 'by', 'as', 'satisfies',
    // Component system
    'component', 'render', 'slot', 'offer', 'accept',
    // Other
    'use', 'debugger', 'it',
  ];

  const LITERALS = [
    'true', 'false', 'yes', 'no',
    'null', 'undefined', 'NaN', 'Infinity', 'this',
  ];

  const BUILT_INS = [
    'console', 'process', 'require', 'module', 'exports',
    'setTimeout', 'setInterval', 'clearTimeout', 'clearInterval',
    'requestAnimationFrame', 'cancelAnimationFrame',
    'Promise', 'Array', 'Object', 'String', 'Number', 'Boolean',
    'Math', 'Date', 'RegExp', 'Error', 'TypeError', 'RangeError',
    'JSON', 'Map', 'Set', 'WeakMap', 'WeakSet',
    'Symbol', 'Proxy', 'Reflect',
    'Buffer', 'Bun',
    'document', 'window', 'globalThis', 'navigator',
    'fetch', 'URL', 'URLSearchParams', 'FormData',
    'Event', 'CustomEvent', 'EventSource',
    'HTMLElement', 'Node', 'NodeList', 'Element',
    'DocumentFragment', 'MutationObserver', 'ResizeObserver',
    'IntersectionObserver',
    // Rip stdlib
    'p', 'pp', 'pj', 'pr', 'abort', 'assert', 'exit', 'kind', 'noop',
    'raise', 'rand', 'sleep', 'todo', 'warn', 'zip', 'toMatchable',
  ];

  const WORDS = { keyword: KEYWORDS, literal: LITERALS, built_in: BUILT_INS };

  // Rip interpolates both spellings in a double-quoted string or heredoc.
  const INTERPOLATION = {
    className: 'subst',
    begin: /#\{|\$\{/, end: /\}/,
    keywords: { keyword: KEYWORDS, literal: LITERALS },
  };

  const STRING_DOUBLE = {
    className: 'string',
    begin: '"', end: '"',
    contains: [hljs.BACKSLASH_ESCAPE, INTERPOLATION],
  };

  const STRING_SINGLE = {
    className: 'string',
    begin: "'", end: "'",
    contains: [hljs.BACKSLASH_ESCAPE],
  };

  const HEREDOC_DOUBLE = {
    className: 'string',
    begin: '"""', end: '"""',
    contains: [hljs.BACKSLASH_ESCAPE, INTERPOLATION],
  };

  const HEREDOC_SINGLE = {
    className: 'string',
    begin: "'''", end: "'''",
    contains: [hljs.BACKSLASH_ESCAPE],
  };

  // A heregex interpolates `#{` alone (`${` is pattern text), and only a
  // `#` after unescaped whitespace comments: `///(a#b)///` and
  // `///Issue\ #(\d+)///` keep theirs as pattern text.
  const HEREGEX = {
    className: 'regexp',
    begin: '///', end: '///[gimsuy]*',
    contains: [
      { ...INTERPOLATION, begin: /#\{/ },
      hljs.COMMENT(/(?<=^|^\s|[^\\]\s)#(?!\{)/, /$/),
    ],
  };

  // A slash tight after a value divides (`y/2`, `f(x)/2`, `count!/2`);
  // spaced after one, a space after the slash marks the division
  // (`a / b / c`); after anything else it opens a regex whatever follows
  // (`q = / "/`, `replace(/ +/g, ' ')`), so `s.match /x/` stays a regex.
  // The Vim and TextMate grammars draw the same line. A regex is one line,
  // and a class may hold a `/`.
  const REGEX = {
    className: 'regexp',
    begin: /(?<![\w$)\]}@])(?<![\w$)\]][!?])(?:(?<=[\w$)\]}@'"]\s)\/(?![/*+?]|=?\s)|(?<![\w$)\]}@'"]\s)(?<=\s)\/(?![/*+?])|(?<!\s)\/(?![/*+?]))(?:[^[\/\\\n]|\\.|\[(?:\\.|[^\]\\\n])*\])*\/[gimsuy]*/,
    relevance: 0,
  };

  // %w[foo bar baz] — word arrays; paired delimiters nest, symmetric repeat
  const WORD_ARRAY = {
    className: 'string',
    variants: [
      { begin: /%w\[/, end: /\]/ },
      { begin: /%w\(/, end: /\)/ },
      { begin: /%w\{/, end: /\}/ },
      { begin: /%w</, end: />/ },
      { match: /%w([^\s\w([{<])(?:\\.|(?!\1).)*\1/ },
    ],
  };

  // Exactly three hashes at the START of a line open a block; mid-line
  // `###` and a `####` banner are line comments (the editor grammars
  // draw the same line).
  const BLOCK_COMMENT = {
    className: 'comment',
    begin: /^[ \t]*###(?!#)/, end: /(?<!#)###(?!#)/,
    contains: [hljs.PHRASAL_WORDS_MODE],
  };

  const LINE_COMMENT = hljs.COMMENT('#', '$');

  // A line that is exactly `__DATA__` ends the program: the rest of the
  // input is the __DATA__ section, raw text the compiler never scans.
  // It opens only where a top-level mode may begin, so a marker line
  // inside a string or block comment stays that mode's text.
  const DATA_SECTION = {
    begin: /^__DATA__(?=\r?$)/m,
    beginScope: 'meta',
    end: /(?!)/,
    className: 'string',
  };

  const NUMBER = {
    className: 'number',
    variants: [
      { begin: /0x[0-9a-fA-F](?:_?[0-9a-fA-F])*n?/ },
      { begin: /0o[0-7](?:_?[0-7])*n?/ },
      { begin: /0b[01](?:_?[01])*n?/ },
      { begin: /\d[\d_]*(?:\.[\d][\d_]*)?(?:[eE][+-]?\d[\d_]*)?n?/ },
    ],
    relevance: 0,
  };

  const INSTANCE_VAR = {
    className: 'variable',
    begin: /@[a-zA-Z_$][\w$]*/,
  };

  // :name / :domain.name / :kebab-name / :save! / :valid? → Symbol.for("…")
  // The `!`/`?` suffix highlights only at a claim boundary, mirroring
  // the lexer (`:a!=b` keeps `!=` as an operator).
  const SYMBOL_LIT = {
    className: 'symbol',
    match: /(?<![\w$]):[a-zA-Z_$][\w$]*(?:[.-][a-zA-Z_$][\w$]*)*(?:[!?](?=[\s,)\]};:]|$))?/,
  };

  const CLASS_NAME = {
    className: 'title.class',
    begin: /[A-Z][\w]*/,
  };

  const FUNCTION_DEF = {
    className: 'function',
    begin: /\bdef\s+/,
    end: /[(\s]/,
    excludeEnd: true,
    keywords: { keyword: 'def' },
    contains: [
      WORD_ARRAY,
      SYMBOL_LIT,
      { className: 'title.function', begin: /@?[a-zA-Z_$][\w$]*[!?]?/ },
    ],
  };

  const METHOD_DEF = {
    className: 'function',
    match: /[a-zA-Z_$][\w$]*[!?]?(?=\s*:\s*(?:\([^)]*\)\s*)?[-=]>)/,
    contains: [
      { className: 'title.function', begin: /[a-zA-Z_$][\w$]*[!?]?/ },
    ],
  };

  // `key: value` — an object key, a render attribute, a schema field
  // name, or a type annotation's name; the colon must follow directly
  // (`a ? b : c` is a ternary) and not open `::` or `:=`.
  const OBJECT_KEY = {
    className: 'attr',
    match: /\b[a-zA-Z_$][\w$]*(?:[.-][a-zA-Z_$][\w$]*)*\??(?=:(?![:=]))/,
    relevance: 0,
  };

  const COMPONENT_DEF = {
    className: 'class',
    begin: /\b(?:export\s+)?[A-Z][\w]*\s*=\s*component\b/,
    returnBegin: true,
    keywords: { keyword: ['export', 'component'] },
    contains: [
      { className: 'title.class', begin: /[A-Z][\w]*/ },
    ],
  };

  const CLASS_DEF = {
    className: 'class',
    beginKeywords: 'class',
    end: /$/,
    contains: [
      { className: 'title.class', begin: /[A-Z][\w]*/ },
      { beginKeywords: 'extends', contains: [CLASS_NAME] },
    ],
  };

  // *{...} map literal sigil. Distinctively Rip, so unlike the general
  // operator rule it carries relevance and boosts language auto-detection.
  const MAP_LITERAL = {
    className: 'operator',
    begin: /\*(?=\{)/,
    relevance: 5,
  };

  // Longest spelling first: the reactive arrows (`~>`, `<~`, `!>`),
  // compound assignments, shifts, and increments are one token each.
  const OPERATORS = {
    className: 'operator',
    begin: /::|:=|~=|~>|<~|!>|<=>|\?=|\$(?=['"])|=!|\?!|=~|>>>=|<<=|>>=|\*\*=|\/\/=|%%=|&&=|\|\|=|\?\?=|[+\-*\/%&|^]=|\?\?|\?\.|\.\.\.|\.\.|=>|->|\+\+|--|\*\*|\/\/|%%|===|!==|==|!=|<=|>=|&&|\|\||>>>|<<|>>|[+\-*\/%&|^~<>=!?]/,
    relevance: 0,
  };

  // `new` is a keyword in two places only: a called `.new` (construction,
  // with an argument list, the dammit bang, or an implicit argument) and
  // the `new.target` meta-property. Anywhere else it is a property name.
  const CONSTRUCTION = {
    match: [/\./, /new(?=\s*\(|!|[ \t]+(?!(?:and|or|not|is|isnt|in|of|instanceof|if|unless|then|else|for|while|until|when|by|as|satisfies)\b)[\w$@"'[{])/],
    scope: { 2: 'keyword' },
    relevance: 0,
  };
  const NEW_TARGET = {
    match: /\bnew\.target\b/,
    className: 'keyword',
  };

  const TYPE_KEYWORDS = {
    className: 'type',
    begin: /\b(?:number|string|boolean|void|any|never|unknown|object|symbol|bigint)\b/,
  };

  // A backtick opens a template-literal TYPE (type Px = `${number}px`):
  // Rip strings are quote-based, so a backtick is the type spelling alone.
  const TEMPLATE_TYPE = {
    className: 'string',
    begin: /`[^`\n]*`/,
  };

  const CODE = [
    DATA_SECTION,
    BLOCK_COMMENT,
    LINE_COMMENT,
    HEREDOC_DOUBLE,
    HEREDOC_SINGLE,
    STRING_DOUBLE,
    STRING_SINGLE,
    HEREGEX,
    REGEX,
    WORD_ARRAY,
    SYMBOL_LIT,
    COMPONENT_DEF,
    FUNCTION_DEF,
    METHOD_DEF,
    OBJECT_KEY,
    CLASS_DEF,
    NUMBER,
    INSTANCE_VAR,
    TYPE_KEYWORDS,
    NEW_TARGET,
    CONSTRUCTION,
    MAP_LITERAL,
    OPERATORS,
    TEMPLATE_TYPE,
  ];

  // Inside a render block a TIGHT `#word` is an element id, never a
  // comment: glued to a word (`div#main.card`) or heading the line
  // (`#main`, an implicit div). A spaced `# word` stays a comment. The
  // lexer takes a glued id only after the tag or `.class` chain heading
  // its line and rejects it elsewhere (`p n#note`), so painting it as an
  // id there costs nothing. The block runs while the
  // lines below `render` indent deeper than it, the span the scanner walks;
  // its end is the newline before a shallower line, so no rule opening at
  // that line's start can claim it first.
  const RENDER_ID = {
    className: 'selector-id',
    match: /(?<=^[ \t]*|[\w-])#[A-Za-z_][\w-]*/,
  };
  const RENDER = {
    begin: [/^[ \t]*/, /render(?=[ \t]*(?:#.*)?$)/],
    beginScope: { 2: 'keyword' },
    'on:begin': (m, resp) => { resp.data.indent = m[1].length; },
    end: /\n(?=([ \t]*)\S)/,
    'on:end': (m, resp) => { if (m[1].length > resp.data.indent) resp.ignoreMatch(); },
    returnEnd: true,
    keywords: WORDS,
    contains: [RENDER_ID, ...CODE],
  };

  return {
    name: 'Rip',
    aliases: ['rip'],
    keywords: WORDS,
    contains: [RENDER, ...CODE],
  };
}
