/**
 * Markdown и подсветка кода для ответов ВИШ AI — без зависимостей.
 * Безопасность: весь текст модели сначала экранируется, HTML из ответа никогда
 * не попадает на страницу как разметка; ссылки — только http(s).
 * Поддержано то, что модель пишет в учебных ответах: заголовки, списки (в том
 * числе вложенные), цитаты, таблицы, блоки кода с языком, `код`, **жирный**,
 * *курсив*, ~~зачёркнутый~~, ссылки. Недописанный блок кода (ответ ещё идёт)
 * рисуется как блок до конца текста.
 */

const ESC = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
export function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ESC[c]);
}

/* ---------- подсветка ---------- */

const WORDS = (s) => new Set(s.split(/\s+/).filter(Boolean));
const C_LIKE = "if else for while do switch case default break continue return goto sizeof typedef struct union enum const static extern volatile register inline void char short int long float double signed unsigned bool true false NULL nullptr";
const LANGS = {
  js: { kw: WORDS("var let const function return if else for while do switch case default break continue new delete typeof instanceof in of class extends super this null undefined true false try catch finally throw async await yield import export from as static get set void interface type enum implements private public protected readonly declare namespace abstract keyof any number string boolean never unknown"), line: "//", block: true, tpl: true },
  py: { kw: WORDS("False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield match case self print len range int float str list dict set tuple"), line: "#", triple: true },
  c: { kw: WORDS(`${C_LIKE} include define ifdef ifndef endif pragma class public private protected virtual override template typename namespace using new delete this throw try catch operator friend auto constexpr std cout cin endl printf scanf main`), line: "//", block: true },
  java: { kw: WORDS("abstract assert boolean break byte case catch char class const continue default do double else enum extends final finally float for if implements import instanceof int interface long native new package private protected public return short static super switch synchronized this throw throws transient try void volatile while true false null var record String System"), line: "//", block: true },
  cs: { kw: WORDS("abstract as base bool break byte case catch char checked class const continue decimal default delegate do double else enum event explicit extern false finally fixed float for foreach goto if implicit in int interface internal is lock long namespace new null object operator out override params private protected public readonly ref return sbyte sealed short sizeof static string struct switch this throw true try typeof uint ulong unchecked unsafe ushort using var virtual void volatile while async await get set Console"), line: "//", block: true },
  go: { kw: WORDS("break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var true false nil int string bool error byte rune float64 make len append fmt"), line: "//", block: true, tpl: true },
  rust: { kw: WORDS("as break const continue crate else enum extern false fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait true type unsafe use where while async await dyn i32 i64 u8 u32 u64 usize f64 bool String Vec Option Some None Ok Err println"), line: "//", block: true },
  kotlin: { kw: WORDS("fun val var if else when for while do return class object interface data sealed open override private public protected internal import package true false null is in as try catch finally throw this super println"), line: "//", block: true },
  php: { kw: WORDS("echo print function return if else elseif for foreach while do switch case default break continue class new public private protected static const true false null array isset unset include require namespace use"), line: "//", block: true },
  sql: { kw: WORDS("select from where and or not insert into values update set delete create table drop alter add column primary key foreign references join left right inner outer full on group by order having as distinct limit offset union all index view null is in between like exists case when then else end count sum avg min max integer int varchar text date default unique check constraint begin commit rollback transaction asc desc"), line: "--", block: true, ci: true },
  sh: { kw: WORDS("if then else elif fi for while do done case esac in function return exit echo export local read cd ls grep sed awk cat sudo apt npm node git"), line: "#" },
  asm: { kw: WORDS("mov add sub mul imul div idiv inc dec cmp jmp je jne jz jnz jg jge jl jle ja jae jb jbe loop call ret push pop int and or xor not shl shr sal sar rol ror lea nop cli sti hlt in out db dw dd dq equ org segment ends assume proc endp end model stack data code byte word dword ptr offset near far ax bx cx dx si di sp bp al ah bl bh cl ch dl dh cs ds es ss eax ebx ecx edx esi edi esp ebp rax rbx rcx rdx"), line: ";", ci: true, hexh: true },
  plain: { kw: new Set() },
};
const ALIAS = {
  javascript: "js", jsx: "js", ts: "js", typescript: "js", tsx: "js", mjs: "js", node: "js", json: "js",
  python: "py", python3: "py", py3: "py",
  "c++": "c", cpp: "c", cxx: "c", cc: "c", h: "c", hpp: "c", arduino: "c",
  "c#": "cs", csharp: "cs",
  golang: "go", rs: "rust", kt: "kotlin",
  bash: "sh", shell: "sh", zsh: "sh", console: "sh", powershell: "sh", ps1: "sh", yaml: "sh", yml: "sh", toml: "sh", ini: "sh",
  mysql: "sql", postgresql: "sql", postgres: "sql", sqlite: "sql", plsql: "sql", tsql: "sql",
  nasm: "asm", masm: "asm", tasm: "asm", x86: "asm", assembly: "asm", assembler: "asm", s: "asm",
  text: "plain", txt: "plain", "": "plain", md: "plain", markdown: "plain",
};

function langOf(name) {
  const n = String(name || "").toLowerCase();
  return LANGS[n] ? n : ALIAS[n] ?? (n ? "generic" : "plain");
}

function reEsc(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Код → HTML со спанами hl-*. Текст экранируется по кусочкам, разметка — только наша. */
export function highlight(code, lang) {
  const key = langOf(lang);
  if (key === "plain" || code.length > 60000) return escapeHtml(code);
  const L = LANGS[key] ?? { kw: new Set(), line: code.includes("#include") ? "//" : null, block: true };
  const parts = [];
  if (L.block) parts.push("\\/\\*[\\s\\S]*?(?:\\*\\/|$)");
  if (L.line) parts.push(`${reEsc(L.line)}[^\\n]*`);
  if (key === "generic") parts.push("\\/\\/[^\\n]*", "#[^\\n]*");
  const COM = parts.length;
  const strs = [];
  if (L.triple) strs.push(`"""[\\s\\S]*?(?:"""|$)`, `'''[\\s\\S]*?(?:'''|$)`);
  strs.push(`"(?:\\\\.|[^"\\\\\\n])*"?`, `'(?:\\\\.|[^'\\\\\\n])*'?`);
  if (L.tpl) strs.push("`(?:\\\\.|[^`\\\\])*`?");
  const num = L.hexh ? "\\b(?:0x[\\da-f]+|[0-9][0-9a-f]*h|\\d+(?:\\.\\d+)?)\\b" : "\\b(?:0x[\\da-f]+|0b[01]+|\\d+(?:\\.\\d+)?(?:e[+-]?\\d+)?)\\b";
  const re = new RegExp(`(${parts.join("|") || "(?!)"})|(${strs.join("|")})|(${num})|([A-Za-z_$][\\w$]*)`, "gi");
  void COM;
  let out = "";
  let last = 0;
  for (let m; (m = re.exec(code)); ) {
    if (m[0] === "") {
      re.lastIndex++;
      continue;
    }
    out += escapeHtml(code.slice(last, m.index));
    const t = escapeHtml(m[0]);
    if (m[1]) out += `<span class="hl-com">${t}</span>`;
    else if (m[2]) out += `<span class="hl-str">${t}</span>`;
    else if (m[3]) out += `<span class="hl-num">${t}</span>`;
    else {
      const word = L.ci ? m[0].toLowerCase() : m[0];
      if (L.kw.has(word)) out += `<span class="hl-kw">${t}</span>`;
      else if (code[re.lastIndex] === "(") out += `<span class="hl-fn">${t}</span>`;
      else out += t;
    }
    last = re.lastIndex;
  }
  return out + escapeHtml(code.slice(last));
}

/* ---------- строчная разметка ---------- */

function inline(src) {
  const slots = [];
  const keep = (html) => `\u0000${slots.push(html) - 1}\u0000`;
  let s = String(src).replace(/\u0000/g, "");
  // `код` — первым: внутри него ничего не размечается
  s = s.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (_, _t, c) => keep(`<code>${escapeHtml(c.trim() ? c.replace(/^ (.*) $/, "$1") : c)}</code>`));
  // [текст](https://…)
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, text, url) => keep(`<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${formatEm(escapeHtml(text))}</a>`));
  // голые адреса
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"*_])/g, (_, pre, url) => pre + keep(`<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(url)}</a>`));
  s = formatEm(escapeHtml(s));
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => slots[Number(i)]);
}

function formatEm(s) {
  return s
    .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "<strong>$1</strong>")
    .replace(/__(?=\S)([\s\S]*?\S)__(?!\w)/g, "<strong>$1</strong>")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<del>$1</del>")
    .replace(/(^|[^*\w])\*(?=[^\s*])([^*\n]*?[^\s*])\*(?!\*)/g, "$1<em>$2</em>")
    .replace(/(^|[^\w])_(?=[^\s_])([^_\n]*?[^\s_])_(?!\w)/g, "$1<em>$2</em>");
}

/* ---------- блоки ---------- */

const RE_FENCE = /^(\s*)(`{3,}|~{3,})\s*([^\s`]*)\s*$/;
const RE_HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const RE_HR = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const RE_QUOTE = /^\s{0,3}>\s?/;
const RE_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])(\s+)(.*)$/;
const RE_TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;

function isTableStart(lines, i) {
  return (lines[i] ?? "").includes("|") && RE_TABLE_SEP.test(lines[i + 1] ?? "") && (lines[i + 1] ?? "").includes("-");
}

function startsBlock(lines, i) {
  const l = lines[i];
  return RE_FENCE.test(l) || RE_HEADING.test(l) || RE_HR.test(l) || RE_QUOTE.test(l) || RE_ITEM.test(l) || isTableStart(lines, i);
}

function splitRow(line) {
  let s = line.trim();
  if (s.startsWith("|")) s = s.slice(1);
  if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
  return s.split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, "|"));
}

function codeBlock(code, lang) {
  const label = lang ? escapeHtml(lang) : "код";
  return `<div class="code"><div class="code-head"><span>${label}</span><button type="button" class="code-copy" data-copy>Копировать</button></div><pre><code>${highlight(code, lang)}</code></pre></div>`;
}

function dedent(line, n) {
  let i = 0;
  while (i < n && i < line.length && line[i] === " ") i++;
  return line.slice(i);
}

function list(lines, i) {
  const first = RE_ITEM.exec(lines[i]);
  const base = first[1].length;
  const ordered = /\d/.test(first[2]);
  const start = ordered ? parseInt(first[2], 10) : 1;
  const items = [];
  let cur = null;
  let contentIndent = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      let j = i + 1;
      while (j < lines.length && !lines[j].trim()) j++;
      if (j >= lines.length) break;
      const nm = RE_ITEM.exec(lines[j]);
      const ind = lines[j].length - lines[j].trimStart().length;
      if ((nm && nm[1].length >= base && /\d/.test(nm[2]) === ordered) || ind > base) {
        if (cur) cur.push("");
        i++;
        continue;
      }
      break;
    }
    const m = RE_ITEM.exec(line);
    if (m && m[1].length <= base + 1 && m[1].length >= base - 1 && /\d/.test(m[2]) === ordered) {
      cur = [m[4]];
      items.push(cur);
      contentIndent = m[1].length + m[2].length + Math.min(m[3].length, 4);
      i++;
      continue;
    }
    const ind = line.length - line.trimStart().length;
    if (cur && (ind > base || (!m && !startsBlock(lines, i)))) {
      cur.push(ind > base ? dedent(line, contentIndent) : line.trim());
      i++;
      continue;
    }
    break;
  }
  const tag = ordered ? "ol" : "ul";
  const attr = ordered && start !== 1 ? ` start="${start}"` : "";
  const body = items
    .map((it) => {
      let html = blocks(it);
      const single = /^<p>([\s\S]*?)<\/p>(?=<(?:ul|ol)|$)/.exec(html);
      if (single) html = single[1] + html.slice(single[0].length);
      return `<li>${html}</li>`;
    })
    .join("");
  return { html: `<${tag}${attr}>${body}</${tag}>`, next: i };
}

function blocks(lines) {
  let html = "";
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    let m;
    if ((m = RE_FENCE.exec(line))) {
      const fence = m[2];
      const indent = m[1].length;
      const code = [];
      i++;
      while (i < lines.length && !(lines[i].trim().startsWith(fence[0].repeat(fence.length)) && /^\s*[`~]+\s*$/.test(lines[i]))) {
        code.push(dedent(lines[i], indent));
        i++;
      }
      if (i < lines.length) i++;
      html += codeBlock(code.join("\n"), m[3]);
      continue;
    }
    if ((m = RE_HEADING.exec(line))) {
      const level = Math.min(m[1].length, 4);
      html += `<h${level}>${inline(m[2])}</h${level}>`;
      i++;
      continue;
    }
    if (RE_HR.test(line)) {
      html += "<hr>";
      i++;
      continue;
    }
    if (RE_QUOTE.test(line)) {
      const q = [];
      while (i < lines.length && lines[i].trim() && RE_QUOTE.test(lines[i])) q.push(lines[i++].replace(RE_QUOTE, ""));
      html += `<blockquote>${blocks(q)}</blockquote>`;
      continue;
    }
    if (isTableStart(lines, i)) {
      const head = splitRow(lines[i]);
      const align = splitRow(lines[i + 1]).map((c) => (c.startsWith(":") && c.endsWith(":") ? "center" : c.endsWith(":") ? "right" : ""));
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].trim() && lines[i].includes("|")) rows.push(splitRow(lines[i++]));
      const cell = (tag, c, k) => `<${tag}${align[k] ? ` class="al-${align[k]}"` : ""}>${inline(c)}</${tag}>`;
      html += `<div class="table-wrap"><table><thead><tr>${head.map((c, k) => cell("th", c, k)).join("")}</tr></thead><tbody>${rows
        .map((r) => `<tr>${head.map((_, k) => cell("td", r[k] ?? "", k)).join("")}</tr>`)
        .join("")}</tbody></table></div>`;
      continue;
    }
    if (RE_ITEM.test(line)) {
      const r = list(lines, i);
      html += r.html;
      i = r.next;
      continue;
    }
    const para = [line.trim()];
    i++;
    while (i < lines.length && lines[i].trim() && !startsBlock(lines, i)) para.push(lines[i++].trim());
    html += `<p>${inline(para.join("\n")).replace(/\n/g, "<br>")}</p>`;
  }
  return html;
}

/** Markdown → безопасный HTML. */
export function renderMarkdown(src) {
  return blocks(String(src ?? "").replace(/\r\n?/g, "\n").split("\n"));
}
