// Gera o site estático em dist/ a partir do vault cortex (só leitura).
// Cada pasta do menu vira uma seção; a nota com o nome da pasta é a página da seção.
// Blocos dataview viram tabelas geradas aqui; o que não der para interpretar some.
import { readFile, writeFile, mkdir, rm, readdir, copyFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parse as parseYaml } from 'yaml';
import { Marked } from 'marked';

const ROOT = path.resolve(import.meta.dirname, '..');
const SRC = path.join(ROOT, 'src');
const OUT = path.join(ROOT, 'dist');
const VAULT = path.resolve(ROOT, process.env.CONTENT_DIR ?? '../../cortex');

const SECTIONS = ['Finanças', 'Igreja', 'Projetos', 'Pessoal'];
// Sistema fica fora do menu; só estas partes viram página
const SISTEMA = ['Sistema', 'Sistema/Painéis'];
const ANEXOS = 'Sistema/Anexos';

const marked = new Marked({ gfm: true });
const WIKILINK = /(!?)\[\[([^\]|#]+?)\\?(?:#[^\]|]*)?(?:\\?\|([^\]]+))?\]\]/g;

// ---------- utilidades ----------

const nfc = (s) => s.normalize('NFC');
const slugify = (s) =>
  s.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const escapeHtml = (s = '') =>
  String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const linkTarget = (v) => (typeof v === 'string' ? v.match(/\[\[([^\]|#]+)/)?.[1]?.trim() : null);
const hash = (s) => createHash('sha256').update(s).digest('hex').slice(0, 10);
const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);

const MONTHS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];
function shortDate(iso) {
  const [y, m, d] = iso.split('-');
  return `${Number(d)} ${MONTHS[Number(m) - 1]} ${y}`;
}
const number = (n) => n.toLocaleString('pt-BR', Number.isInteger(n) ? {} : { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// ---------- leitura do vault ----------

// Emojis no começo dos títulos ficam só no vault; no site, poluem a tela
const LEADING_EMOJI = /^(?:[\p{Extended_Pictographic}\p{Emoji_Modifier}\u{FE0F}\u{200D}\u{20E3}]|[0-9#*]\u{FE0F}?\u{20E3})+\s*/u;
const stripEmoji = (s) => s.replace(LEADING_EMOJI, '');

function splitFrontmatter(src) {
  const m = src.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!m) return { data: {}, body: src };
  return { data: parseYaml(m[1]) ?? {}, body: src.slice(m[0].length) };
}

async function readNote(file, rel) {
  const raw = (await readFile(file, 'utf8')).replace(/^﻿/, '').replace(/\r\n/g, '\n');
  const { data, body } = splitFrontmatter(raw);
  const name = nfc(path.basename(file, '.md'));
  const title = stripEmoji(body.match(/^# (.+)$/m)?.[1]?.trim() ?? name);
  return { name, data, body, title, folder: nfc(path.dirname(rel).split(path.sep).join('/')) };
}

async function walk(dir, rel = '', recursive = true) {
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory() && recursive) out.push(...await walk(path.join(dir, e.name), r));
    else if (e.isFile()) out.push(nfc(r));
  }
  return out;
}

async function loadNotes() {
  const files = [];
  for (const s of SECTIONS) if (existsSync(path.join(VAULT, s))) files.push(...await walk(path.join(VAULT, s), s));
  for (const s of SISTEMA) files.push(...(await walk(path.join(VAULT, s), s, false)));
  const notes = [];
  for (const rel of files.filter((f) => f.endsWith('.md'))) {
    const n = await readNote(path.join(VAULT, rel), rel);
    const section = rel.split('/')[0];
    const isIndex = n.name === section && n.folder === section;
    const parts = [section, ...n.folder.split('/').slice(1), ...(isIndex ? [] : [n.name])];
    n.url = `/${parts.map(slugify).join('/')}/`;
    n.section = section;
    n.isIndex = isIndex;
    notes.push(n);
  }
  return notes;
}

// ---------- dataview (só o subconjunto usado no vault) ----------

const field = (note, key) => {
  if (key === 'file.link') return `[[${note.name}]]`;
  if (key === 'file.name') return note.name;
  return note.data[key];
};

function parseWhere(expr, self) {
  return expr.split(/\s+AND\s+/i).map((c) => {
    c = c.trim();
    let m;
    if ((m = c.match(/^!\s*([\wÀ-ſ.-]+)$/))) return (n) => !field(n, m[1]);
    if ((m = c.match(/^([\wÀ-ſ.-]+)\s*=\s*"([^"]*)"$/))) return (n) => String(field(n, m[1]) ?? '') === m[2];
    if ((m = c.match(/^contains\(list\(([^)]*)\),\s*([\wÀ-ſ.-]+)\)$/))) {
      const values = [...m[1].matchAll(/"([^"]*)"/g)].map((x) => x[1]);
      return (n) => values.includes(String(field(n, m[2]) ?? ''));
    }
    if ((m = c.match(/^contains\(([\wÀ-ſ.-]+),\s*this\.file\.link\)$/))) {
      return (n) => [field(n, m[1]) ?? []].flat().some((v) => nfc(linkTarget(v) ?? '') === self.name);
    }
    throw new Error(`WHERE não suportado: ${c}`);
  });
}

// Coluna: campo, ou conta simples com + e * (ex.: entrada + valor-parcela * parcelas, sum(pagamentos.valor))
function evalExpr(note, expr) {
  if (!/[+*]|^sum\(/.test(expr)) return field(note, expr);
  const factor = (f) => {
    f = f.trim();
    const s = f.match(/^sum\(([\wÀ-ſ-]+)\.([\wÀ-ſ-]+)\)$/);
    if (s) return [field(note, s[1]) ?? []].flat().reduce((t, x) => t + Number(x?.[s[2]] ?? 0), 0);
    return /^-?\d+(\.\d+)?$/.test(f) ? Number(f) : Number(field(note, f) ?? 0);
  };
  const total = expr.split(/\s\+\s/).reduce((t, term) => t + term.split(/\s\*\s/).reduce((p, f) => p * factor(f), 1), 0);
  return Math.round(total * 100) / 100;
}

function compare(a, b) {
  const empty = (v) => v === undefined || v === null || v === '';
  if (empty(a) || empty(b)) return empty(a) - empty(b);
  if (typeof a === 'number' && typeof b === 'number') return a - b;
  return String(a).localeCompare(String(b), 'pt-BR');
}

const FECHADOS = ['quitada', 'pausada']; // escondidas atrás do link na tabela (dívida quitada, conta pausada)
const SOMAR = ['Parcela', 'Valor', 'Total pago', 'Total da dívida'];

function runDataview(query, self, notes) {
  const q = query.replace(/\s+/g, ' ').trim();
  const m = q.match(/^TABLE WITHOUT ID (.+?) FROM "([^"]+)"(?: WHERE (.+?))?(?: GROUP BY ([\wÀ-ſ.-]+))?(?: SORT (.+))?$/i);
  if (!m) throw new Error('consulta não suportada');
  const [, colsSrc, from, where, groupBy, sort] = m;
  const cols = colsSrc.split(/,(?![^(]*\))/).map((c) => {
    const [, expr, label] = c.trim().match(/^(.+?)(?: AS "([^"]+)")?$/);
    return { expr: expr.trim(), label: label ?? expr.trim() };
  });
  const filters = where ? parseWhere(where, self) : [];
  let rows = notes.filter((n) => (n.folder === from || n.folder.startsWith(`${from}/`)) && filters.every((f) => f(n)));
  const sorts = sort ? sort.split(',').map((s) => { const [k, dir] = s.trim().split(/\s+/); return { k, desc: /desc/i.test(dir ?? '') }; }) : [];

  let get = (row, expr) => evalExpr(row, expr);
  if (groupBy) {
    const groups = new Map();
    for (const n of rows) {
      const key = field(n, groupBy) ?? '';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(n);
    }
    rows = [...groups].map(([key, items]) => ({ key, items }));
    get = (row, expr) => (expr === groupBy ? row.key : expr.startsWith('rows.') ? row.items.map((n) => field(n, expr.slice(5))) : undefined);
  }
  rows.sort((a, b) => {
    for (const { k, desc } of sorts) {
      const c = compare(get(a, k), get(b, k));
      if (c) return desc ? -c : c;
    }
    return 0;
  });
  if (!rows.length) return '<p class="empty">Nada por aqui.</p>';
  const cell = (v) => (Array.isArray(v) ? v.map(inlineValue).join(', ') : inlineValue(v));
  const tr = (r, cls = '') => `<tr${cls}>${cols.map((c) => `<td>${cell(get(r, c.expr))}</td>`).join('')}</tr>`;
  // Linhas encerradas (dívida quitada, conta encerrada) ficam escondidas atrás de um link na própria tabela
  const fechada = (r) => !groupBy && FECHADOS.includes(String(r.data?.status ?? ''));
  const abertas = rows.filter((r) => !fechada(r));
  const fechadas = rows.filter(fechada);
  const rotulo = fechadas.length ? `${fechadas[0].data.status}s` : '';
  const toggle = fechadas.length
    ? `<tr class="toggle-fechadas"><td colspan="${cols.length}"><a href="#" onclick="const t=this.closest('table');t.classList.toggle('abrir');this.textContent=t.classList.contains('abrir')?'ocultar ${rotulo}':'ver ${fechadas.length} ${rotulo}';return false">ver ${fechadas.length} ${rotulo}</a></td></tr>`
    : '';
  // Linha de total (só nas tabelas de finanças): soma das colunas de dinheiro, só das linhas ativas
  const somar = from.startsWith('Finanças/') && !groupBy ? cols.map((c) => SOMAR.includes(c.label)) : [];
  const ativas = rows.filter((r) => r.data?.status === 'ativa');
  const total = somar.some(Boolean)
    ? `<tr class="total">${cols.map((c, i) => `<td>${i === 0 ? `Total · ${ativas.length} ativas` : somar[i] ? inlineValue(Math.round(ativas.reduce((s, r) => s + (Number(get(r, c.expr)) || 0), 0) * 100) / 100) : ''}</td>`).join('')}</tr>`
    : '';
  return `<div class="table-wrap"><table><thead><tr>${cols.map((c) => `<th>${escapeHtml(c.label)}</th>`).join('')}</tr></thead>
<tbody>${abertas.map((r) => tr(r)).join('\n')}${total}${fechadas.map((r) => tr(r, ' class="fechada"')).join('\n')}${toggle}</tbody></table></div>`;
}

// Valor de frontmatter em HTML: wikilink vira link, número no formato brasileiro, data curta
let LINKS = new Map();
function inlineValue(v) {
  if (v === undefined || v === null || v === '') return '<span class="muted">—</span>';
  if (typeof v === 'number') return number(v);
  if (typeof v === 'boolean') return v ? 'sim' : 'não';
  if (Array.isArray(v)) return v.map(inlineValue).join(', ');
  if (typeof v === 'object') return escapeHtml(JSON.stringify(v));
  const s = String(v);
  if (isDate(s)) return escapeHtml(shortDate(s));
  if (/^https?:\/\/\S+$/.test(s)) return `<a href="${escapeHtml(s)}" rel="noopener">${escapeHtml(s.replace(/^https?:\/\//, ''))}</a>`;
  return marked.parseInline(resolveWikilinks(escapeHtml(s)));
}

// ---------- markdown do Obsidian -> HTML ----------

const attachments = new Map(); // nome do arquivo -> caminho relativo dentro de Anexos
const usedAttachments = new Set();

function resolveWikilinks(md) {
  // Link só para um título da própria nota ([[#Seção]]) vira texto
  md = md.replace(/\[\[#([^\]|]+)(?:\\?\|([^\]]+))?\]\]/g, (_, h, label) => label ?? h);
  return md.replace(WIKILINK, (_, bang, target, label) => {
    target = target.trim();
    if (bang && attachments.has(nfc(target))) {
      usedAttachments.add(nfc(target));
      const width = /^\d+$/.test(label ?? '') ? ` width="${label}"` : '';
      return `<img src="/anexos/${attachments.get(nfc(target)).split('/').map(encodeURIComponent).join('/')}" alt=""${width} loading="lazy">`;
    }
    const text = (label?.trim() && !/^\d+$/.test(label)) ? label.trim() : target;
    const hit = LINKS.get(nfc(target));
    return hit ? `[${text.replace(/[[\]]/g, '\\$&')}](${hit.url})` : text;
  });
}

function extractBlocks(md, blocks, note, notes) {
  // dataview -> tabela gerada (ou some)
  md = md.replace(/^```dataview\n([\s\S]*?)```\n?/gm, (_, q) => {
    try {
      blocks.push(runDataview(q, note, notes));
      return `\n@@BLOCK${blocks.length - 1}@@\n`;
    } catch (e) {
      console.warn(`  dataview ignorado em ${note.name}: ${e.message}`);
      return '';
    }
  });
  // callouts (> [!tipo] Título)
  const lines = md.split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^>\s*\[!([\w-]+)\]([+-]?)\s*(.*)$/);
    if (!m) { out.push(lines[i]); continue; }
    const inner = [];
    while (i + 1 < lines.length && lines[i + 1].startsWith('>')) inner.push(lines[++i].replace(/^>\s?/, ''));
    // dataview dentro do callout (ex.: lista recolhida) vira tabela no próprio corpo
    const innerMd = inner.join('\n').replace(/^```dataview\n([\s\S]*?)```\n?/gm, (_, q) => {
      try { return `\n${runDataview(q, note, notes)}\n\n`; } catch (e) { console.warn(`  dataview ignorado em ${note.name}: ${e.message}`); return ''; }
    });
    const body = marked.parse(innerMd);
    const type = m[1].toLowerCase();
    const title = m[3] ? marked.parseInline(m[3]) : type.charAt(0).toUpperCase() + type.slice(1);
    blocks.push(m[2]
      ? `<details class="callout callout-${type}"${m[2] === '+' ? ' open' : ''}><summary class="callout-title">${title}</summary>${body}</details>`
      : `<aside class="callout callout-${type}"><p class="callout-title">${title}</p>${body}</aside>`);
    out.push('', `@@BLOCK${blocks.length - 1}@@`, '');
  }
  return out.join('\n');
}

function renderMarkdown(note, notes) {
  let md = note.body
    .replace(/%%[\s\S]*?%%/g, '')
    .replace(/^\s*# .*\n/, '')
    .replace(/^(#{1,6} )(.*)$/gm, (_, h, t) => h + stripEmoji(t))
    .replace(/==([^=\n]+)==/g, '<mark>$1</mark>');
  md = resolveWikilinks(md);
  const blocks = [];
  md = extractBlocks(md, blocks, note, notes);
  return marked.parse(md)
    .replace(/<p>@@BLOCK(\d+)@@<\/p>/g, (_, i) => blocks[Number(i)])
    .replace(/<table>/g, '<div class="table-wrap"><table>').replace(/<\/table>/g, '</table></div>')
    .replace(/<div class="table-wrap"><div class="table-wrap">/g, '<div class="table-wrap">')
    .replace(/<\/table><\/div><\/div>/g, '</table></div>');
}

// Propriedades da nota (frontmatter), recolhidas no topo do artigo
const HIDDEN_PROPS = new Set(['tipo', 'tags']);
function propsBlock(data) {
  const rows = Object.entries(data).filter(([k, v]) => !HIDDEN_PROPS.has(k) && v !== null && v !== '');
  if (!rows.length) return '';
  const value = (v) => {
    if (Array.isArray(v) && v.length && v.every((x) => x && typeof x === 'object' && !Array.isArray(x))) {
      const keys = [...new Set(v.flatMap(Object.keys))];
      return `<div class="table-wrap"><table class="mini"><thead><tr>${keys.map((k) => `<th>${escapeHtml(k)}</th>`).join('')}</tr></thead>
<tbody>${v.map((r) => `<tr>${keys.map((k) => `<td>${inlineValue(r[k])}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`;
    }
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      return `<dl class="props-inner">${Object.entries(v).map(([k, x]) => `<dt>${escapeHtml(k)}</dt><dd>${inlineValue(x)}</dd>`).join('')}</dl>`;
    }
    return Array.isArray(v) && !v.length ? '<span class="muted">—</span>' : inlineValue(v);
  };
  return `<details class="props"><summary>Propriedades</summary>
<dl>${rows.map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${value(v)}</dd>`).join('\n')}</dl>
</details>`;
}

// ---------- templates ----------

function layout({ title, content, assets, current }) {
  const nav = [['Início', '/'], ['Uso do PC', '/uso/'], ...SECTIONS.map((s) => [s, `/${slugify(s)}/`])]
    .map(([label, href]) => `<a href="${href}"${label === current ? ' aria-current="page"' : ''}>${label}</a>`).join('');
  return `<!doctype html>
<html lang="pt-BR">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex, nofollow">
<title>${escapeHtml(title ? `${title} · cortex` : 'cortex')}</title>
<meta name="theme-color" content="#f7f7f5" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#121314" media="(prefers-color-scheme: dark)">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<link rel="apple-touch-icon" href="/apple-touch-icon.png">
<link rel="manifest" href="/manifest.webmanifest">
<meta name="apple-mobile-web-app-title" content="cortex">
<script>try { const t = localStorage.getItem('tema'); if (t) document.documentElement.dataset.theme = t; } catch {}</script>
<link rel="stylesheet" href="${assets.css}">
<script src="${assets.js}" defer></script>
</head>
<body>
<header class="site-header">
  <div class="wrap">
    <nav class="menu" aria-label="Seções">${nav}</nav>
    <button class="theme-toggle" type="button" data-theme-toggle aria-label="Trocar tema"></button>
  </div>
</header>
<main class="wrap">
${content}
</main>
</body>
</html>
`;
}

function notePage(n, sectionIndex) {
  const date = ['data', 'ida', 'criado', 'início'].map((k) => n.data[k]).find(isDate);
  const meta = [n.data.tipo, n.data.status, date && shortDate(date)].filter(Boolean).map(escapeHtml).join(' · ');
  const back = n.isIndex ? '' : `<a class="back" href="${sectionIndex?.url ?? `/${slugify(n.section)}/`}">← ${escapeHtml(n.section)}</a>`;
  return `
<article>
  ${back}
  <header class="note-header">
    ${meta ? `<p class="meta">${meta}</p>` : ''}
    <h1>${escapeHtml(n.title)}</h1>
  </header>
  ${n.isIndex ? '' : propsBlock(n.data)}
  <div class="prose">
${n.html}
  </div>
  ${n.extra ?? ''}
</article>`;
}

// Seção sem nota principal (ex.: Pessoal): lista das notas, das mais recentes para as mais antigas
function sectionList(section, notes) {
  const items = notes.filter((n) => n.section === section && !n.isIndex);
  const when = (n) => ['data', 'ida', 'criado', 'início', 'mês'].map((k) => n.data[k]).find((v) => v) ?? '';
  items.sort((a, b) => compare(when(b), when(a)) || a.title.localeCompare(b.title, 'pt-BR'));
  return `<ul class="note-list">${items.map((n) => {
    const d = when(n);
    const meta = [n.data.tipo, n.data.status, isDate(String(d)) && shortDate(String(d))].filter(Boolean).map(escapeHtml).join(' · ');
    return `<li><a class="card" href="${n.url}"><span class="meta">${meta}</span><strong>${escapeHtml(n.title)}</strong></a></li>`;
  }).join('\n')}</ul>`;
}

// ---------- Início (F2) ----------
// O build junta os dados; as datas relativas ("amanhã", "dia 06 passou", a semana) são calculadas no navegador
// (src/app.js), para o site não precisar ser gerado de novo todo dia. Especificação: Sistema/Painéis/Plano do site.md.

const brl = (v) => `R$ ${Number(v).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const pad = (n) => String(n).padStart(2, '0');
const lastDay = (ym) => { const [y, m] = ym.split('-').map(Number); return new Date(Date.UTC(y, m, 0)).getUTCDate(); };
const dayOf = (ym, d) => `${ym}-${pad(Math.min(Number(d), lastDay(ym)))}`;
const addMonths = (ym, k) => { const [y, m] = ym.split('-').map(Number); const t = y * 12 + m - 1 + k; return `${Math.floor(t / 12)}-${pad((t % 12) + 1)}`; };
const monthDiff = (a, b) => { const [ya, ma] = a.split('-').map(Number); const [yb, mb] = b.split('-').map(Number); return (yb - ya) * 12 + (mb - ma); };
const AREA_DA_CATEGORIA = { casa: 'casa', igreja: 'igreja' }; // o resto das contas é finanças

function homeData(notes) {
  const inFolder = (f) => notes.filter((n) => n.folder === f);
  const meses = new Map(inFolder('Finanças/Meses').filter((n) => n.data.tipo === 'mes').map((n) => [String(n.data['mês']), n]));
  const contas = inFolder('Finanças/Contas').filter((n) => n.data.tipo === 'conta' && n.data.status === 'ativa');
  const dividas = inFolder('Finanças/Dívidas').filter((n) => n.data.tipo === 'divida' && ['ativa', 'a contratar'].includes(n.data.status));

  // Meses com nota + o mês do build e os dois seguintes (contas recorrentes ainda sem nota)
  const now = new Date().toISOString().slice(0, 7);
  const months = [...new Set([...meses.keys(), now, addMonths(now, 1), addMonths(now, 2)])].sort();

  // Um pagamento conta para o mês do campo `mês` (pagamento adiantado) ou, sem ele, para o mês da nota
  const pagosPorMes = new Map();
  for (const [m, n] of meses) {
    for (const p of [n.data.pagamentos ?? []].flat()) {
      const k = String(p?.['mês'] ?? m);
      pagosPorMes.set(k, [...(pagosPorMes.get(k) ?? []), p]);
    }
  }

  const eventos = [];
  const resumo = {};
  for (const ym of months) {
    const nota = meses.get(ym);
    const pagos = pagosPorMes.get(ym) ?? [];
    const pagou = (campo, nome) => pagos.some((p) => nfc(linkTarget(p?.[campo]) ?? '') === nome);
    let aPagar = 0;
    for (const c of contas) {
      if (pagou('conta', c.name)) continue;
      aPagar++;
      const area = AREA_DA_CATEGORIA[c.data.categoria] ?? 'finanças';
      const pref = c.data['pagar-em'] || c.data.vencimento;
      if (!pref) {
        eventos.push({ data: `${ym}-${pad(lastDay(ym))}`, area, titulo: c.name, obs: `${brl(c.data.valor)} · até o fim do mês`, conta: true, valor: Number(c.data.valor), semData: true });
      } else {
        eventos.push({ data: dayOf(ym, pref), limite: dayOf(ym, c.data.vencimento || pref), area, titulo: c.name, obs: brl(c.data.valor), conta: true, valor: Number(c.data.valor) });
      }
    }
    for (const d of dividas) {
      const inicio = String(d.data.inicio ?? '');
      const dia = d.data.vencimento ? pad(Number(d.data.vencimento)) : /^\d{4}-\d{2}-\d{2}$/.test(inicio) ? inicio.slice(8) : 10;
      const pagouDivida = pagou('divida', d.name) || [d.data.pagamentos ?? []].flat().some((p) => String(p?.data ?? '').startsWith(ym));
      if (pagouDivida) continue;
      if (d.data.status === 'a contratar' && inicio.slice(0, 7) === ym) {
        aPagar++;
        eventos.push({ data: dayOf(ym, 10), area: 'finanças', titulo: d.name, obs: `contratar · entrada ${brl(d.data.entrada ?? 0)}`, conta: true, valor: Number(d.data.entrada ?? 0), detalhe: 'entrada do parcelamento' });
      } else if (d.data.status === 'ativa' && d.data['primeira-parcela']) {
        const k = monthDiff(String(d.data['primeira-parcela']), ym) + 1;
        if (k < 1 || k > Number(d.data.parcelas)) continue;
        aPagar++;
        eventos.push({ data: dayOf(ym, dia), area: 'finanças', titulo: d.name, obs: `parcela ${k} de ${d.data.parcelas} · ${brl(d.data['valor-parcela'])}`, conta: true, valor: Number(d.data['valor-parcela']), detalhe: `parcela ${k} de ${d.data.parcelas}` });
      }
    }
    eventos.push({ data: dayOf(ym, 15), area: 'finanças', titulo: 'Extrato', obs: 'conferir no meio do mês', curto: 'conferir o extrato' });
    eventos.push({ data: dayOf(ym, 30), area: 'finanças', titulo: 'Fechar o mês', obs: 'conferir o extrato', curto: 'fechar o mês' });
    for (const c of [nota?.data.compromissos ?? []].flat()) {
      if (c?.data) eventos.push({ data: String(c.data), area: c['área'] ?? 'pessoal', titulo: c['título'] ?? '', obs: c.obs ?? '' });
    }
    if (nota) {
      const teto = Number(nota.data['teto-dia-a-dia'] ?? 0);
      const usado = Object.values(nota.data.gastos ?? {}).reduce((s, v) => s + (Number(v) || 0), 0);
      const pagas = [nota.data.pagamentos ?? []].flat().map((x) => ({ nome: linkTarget(x?.conta ?? x?.divida) ?? '', valor: Number(x?.valor ?? 0), obs: x?.obs ?? '' }))
        .sort((a, b) => b.valor - a.valor);
      resumo[ym] = { teto, usado, aPagar, gastos: nota.data.gastos ?? {}, pagas, nota: nota.url };
    }
  }
  eventos.sort((a, b) => a.data.localeCompare(b.data));

  const ultimoSaldo = (d) => Number([d.data.saldos ?? []].flat().at(-1)?.valor ?? d.data.valor ?? 0);
  const dividaTotal = dividas.filter((d) => d.data.painel !== false).reduce((s, d) => s + ultimoSaldo(d), 0);

  // Igreja: GP às quartas (horário e locais da nota Próximo GP), Palavra às terças
  const gp = notes.find((n) => n.name === 'Próximo GP')?.data ?? {};
  const encontros = [gp.encontros ?? []].flat().filter((e) => e?.data).map((e) => ({ data: String(e.data), local: e.local ?? '', horario: e['horário'] ? String(e['horário']) : '' }));
  const palavras = inFolder('Igreja/Palavras').filter((n) => isDate(String(n.data.data ?? '')))
    .map((n) => ({ data: String(n.data.data), titulo: n.name.replace(/^\d{4}-\d{2}-\d{2}\s*/, ''), texto: n.data['texto-base'] ?? '', url: n.url }))
    .sort((a, b) => b.data.localeCompare(a.data));

  // Projetos: contagem por status (sem os que fazem parte de outro)
  const projetos = notes.filter((n) => n.section === 'Projetos' && n.data.tipo === 'projeto' && !n.data['parte-de']);
  const porStatus = {};
  for (const p of projetos) porStatus[p.data.status ?? 'sem status'] = (porStatus[p.data.status ?? 'sem status'] ?? 0) + 1;
  const andamento = projetos.filter((p) => ['ativo', 'em uso'].includes(p.data.status)).map((p) => p.name);

  // Pessoal: viagens e tokens
  const viagens = notes.filter((n) => n.data.tipo === 'viagem' && isDate(String(n.data.ida ?? '')))
    .map((n) => ({ ida: String(n.data.ida), destino: n.data.destino ?? n.title, url: n.url }));
  const tokensNota = notes.find((n) => n.name === 'Uso de tokens')?.data ?? {};
  const tokens = {
    limite: Number(tokensNota['limite-pessoal'] ?? 30),
    meses: [tokensNota['medições'] ?? []].flat().filter((m) => ['script', 'estimativa'].includes(m?.origem) && m['mês'] && !m.parcial)
      .map((m) => ({ mes: String(m['mês']), pct: Number(m['pct-pessoal']) })),
  };


  return {
    nome: 'Mateus',
    eventos, resumo, dividaTotal, gp: { horario: gp['horário'] ? String(gp['horário']) : '', encontros }, palavras: palavras.slice(0, 5),
    projetos: { porStatus, andamento }, viagens, tokens,
  };
}

// ---------- Finanças (F2) ----------
// Especificação: Sistema/Painéis/Painel de Finanças.md. Projeção = cenário E (seção 4).

const RENDA_BASE = 5100;        // seção 4, item 1
const DENTISTA_ATRASADO = 512;  // seção 4, item 6: pago no mês seguinte à quitação da dívida de maior taxa
const CORES_DIVIDA = ['#ff9f0a', '#0a84ff', '#bf5af2', '#30b0c7', '#34c759', '#ff375f', '#ffd60a', '#64d2ff', '#ac8e68', '#8e8e93', '#5e5ce6']; // pela ordem de taxa; sem repetir cor

function financeData(notes) {
  const inFolder = (f) => notes.filter((n) => n.folder === f);
  const contas = inFolder('Finanças/Contas').filter((n) => n.data.tipo === 'conta' && n.data.status === 'ativa');
  // painel: false (ex.: Casa na praia) fica fora do total, do gráfico e dos cards; a parcela ainda pesa na sobra
  const todasComFora = inFolder('Finanças/Dívidas').filter((n) => n.data.tipo === 'divida');
  const todas = todasComFora.filter((n) => n.data.painel !== false);
  const painel = todas.filter((d) => ['ativa', 'a contratar'].includes(d.data.status))
    .sort((a, b) => Number(a.data.prioridade ?? 99) - Number(b.data.prioridade ?? 99) || Number(b.data['taxa-mensal'] ?? 0) - Number(a.data['taxa-mensal'] ?? 0));
  const antecipa = (d) => d.data.antecipar !== false;
  const ultimoMes = inFolder('Finanças/Meses').filter((n) => n.data.tipo === 'mes').sort((a, b) => String(b.data['mês']).localeCompare(String(a.data['mês'])))[0];
  const teto = Number(ultimoMes?.data['teto-dia-a-dia'] ?? 0);

  const saldos = (d) => [d.data.saldos ?? []].flat().filter((x) => x?.['mês']).map((x) => ({ mes: String(x['mês']), valor: Number(x.valor) }));
  const ultimoSaldo = (d) => saldos(d).at(-1)?.valor ?? Number(d.data.valor ?? 0);
  const curto = (d) => (todas.filter((o) => o.name.split(' ')[0] === d.name.split(' ')[0]).length > 1 ? d.name : d.name.split(' ')[0]);
  const mesCurto = (ym) => `${MONTHS[Number(ym.slice(5)) - 1]}/${ym.slice(0, 4)}`;

  // Histórico real: do primeiro ao último mês com saldo (todas as dívidas, inclusive quitadas)
  const ordem = [...painel, ...todas.filter((d) => !painel.includes(d))];
  const mesesReais = [...new Set(todas.flatMap((d) => saldos(d).map((x) => x.mes)))].sort();
  const grafico = mesesReais.map((mes) => ({ mes, tipo: 'real', valores: ordem.map((d) => saldos(d).find((x) => x.mes === mes)?.valor ?? 0) }));

  // Projeção: juros pela taxa de cada uma, a parcela de cada uma, e o extra inteiro na de maior taxa
  const contasTotal = contas.reduce((s, c) => s + Number(c.data.valor ?? 0), 0);
  // Parcelas que pesam todo mês: deixa de fora as dívidas com no máximo uma parcela restante (avulsas, como Josué e Festa)
  const restantes = (d) => Number(d.data.parcelas ?? 0) - Number(d.data['parcelas-pagas'] ?? 0);
  const fora = todasComFora.filter((d) => d.data.painel === false && d.data.status === 'ativa');
  const parcelas = [...painel, ...fora].filter((d) => restantes(d) > 1).reduce((s, d) => s + Number(d.data['valor-parcela'] ?? 0), 0);
  const sobra = RENDA_BASE - contasTotal - parcelas;
  const extra = sobra - teto;
  const estado = ordem.map((d) => ({
    d, saldo: painel.includes(d) ? ultimoSaldo(d) : 0, taxa: Number(d.data['taxa-mensal'] ?? 0) / 100, parcela: Number(d.data['valor-parcela'] ?? 0),
    inicioParcelas: String(d.data['primeira-parcela'] ?? addMonths(String(d.data.inicio ?? '').slice(0, 7) || mesesReais.at(-1), 1)),
    // última parcela do contrato: depois dela o saldo zera (evita resto de arredondamento da taxa)
    fim: d.data['primeira-parcela'] ? addMonths(String(d.data['primeira-parcela']), Number(d.data.parcelas ?? 1) - 1) : null,
    quitacao: null,
  }));
  let dentista = DENTISTA_ATRASADO;
  let mes = mesesReais.at(-1) ?? new Date().toISOString().slice(0, 7);
  for (let i = 0; i < 120 && estado.some((x) => x.saldo > 0.005); i++) {
    mes = addMonths(mes, 1);
    let livre = Math.max(0, extra);
    const prioridade = estado.find((x) => painel.includes(x.d));
    if (dentista && prioridade?.quitacao && monthDiff(prioridade.quitacao, mes) === 1) { livre = Math.max(0, livre - dentista); dentista = 0; }
    for (const x of estado) {
      if (x.saldo <= 0) continue;
      x.saldo *= 1 + x.taxa;
      if (mes >= x.inicioParcelas) x.saldo -= x.parcela;
      if (x.fim && mes >= x.fim && x.saldo > 0) x.saldo = 0;
      if (x.saldo < 0) { livre += -x.saldo; x.saldo = 0; }
    }
    for (const x of estado) {
      if (x.saldo <= 0 || livre <= 0 || !antecipa(x.d)) continue;
      const a = Math.min(livre, x.saldo);
      x.saldo -= a;
      livre -= a;
    }
    for (const x of estado) if (x.saldo <= 0.005 && !x.quitacao && painel.includes(x.d)) { x.saldo = 0; x.quitacao = mes; }
    grafico.push({ mes, tipo: 'projeção', valores: estado.map((x) => Math.max(0, x.saldo)) });
  }

  const dividas = painel.map((d, i) => {
    const e = estado.find((x) => x.d === d);
    const valor = Number(d.data.valor ?? 0);
    const etiquetas = [];
    if (antecipa(d)) etiquetas.push(`prioridade ${painel.filter(antecipa).indexOf(d) + 1}`);
    if (d.data.status === 'a contratar') {
      const ini = String(d.data.inicio ?? '').slice(0, 7);
      const entradaPaga = [d.data.pagamentos ?? []].flat().some((p) => p?.tipo === 'entrada');
      if (entradaPaga) etiquetas.push('entrada paga · aguardando o parcelamento');
      else if (ini) etiquetas.push(`contratar até 10/${ini.slice(5)}`);
    } else if (Number(d.data['parcelas-pagas'] ?? 0) === 0 && d.data['primeira-parcela']) {
      const entrada = [d.data.pagamentos ?? []].flat().some((p) => p?.tipo === 'entrada');
      etiquetas.push(`${entrada ? 'entrada paga · ' : ''}1ª parcela em ${MONTHS[Number(String(d.data['primeira-parcela']).slice(5, 7)) - 1]}`);
    }
    return {
      nome: `${curto(d)} · ${d.data.parcelas}x`,
      curto: curto(d), url: d.url, cor: CORES_DIVIDA[i % CORES_DIVIDA.length], taxa: Number(d.data['taxa-mensal'] ?? 0),
      etiqueta: etiquetas.join(' · '), saldo: ultimoSaldo(d),
      progresso: valor ? Math.max(0, Math.min(1, (valor - ultimoSaldo(d)) / valor)) : 0,
      parcelasPagas: Number(d.data['parcelas-pagas'] ?? 0), parcelas: Number(d.data.parcelas ?? 0), valorParcela: Number(d.data['valor-parcela'] ?? 0),
      estrategia: !antecipa(d) ? 'só as parcelas, sem antecipar'
        : painel.filter(antecipa).indexOf(d) === 0 ? 'antecipar com a sobra'
        : `antecipar depois do ${curto(painel.filter(antecipa)[painel.filter(antecipa).indexOf(d) - 1])}`,
      quitacao: e?.quitacao ? mesCurto(e.quitacao) : '—',
    };
  });
  const series = ordem.map((d, i) => ({ nome: curto(d), taxa: Number(d.data['taxa-mensal'] ?? 0), cor: CORES_DIVIDA[i % CORES_DIVIDA.length] }));
  // Mercado (comida + casa) por mês, do campo `mercado` das notas de mês
  const mercado = inFolder('Finanças/Meses').filter((n) => n.data.tipo === 'mes' && n.data.mercado)
    .map((n) => {
      const m = n.data.mercado;
      const compras = [m.compras ?? []].flat();
      return {
        mes: String(n.data['mês']), previsto: Number(m.previsto ?? 0),
        total: compras.reduce((s, c) => s + Number(c?.valor ?? 0), 0), compras: compras.length,
        porPagamento: compras.reduce((acc, c) => { const k = c?.pagamento ?? 'sem forma'; acc[k] = (acc[k] ?? 0) + Number(c?.valor ?? 0); return acc; }, {}),
        categorias: Object.fromEntries(Object.entries(m.categorias ?? {}).map(([k, v]) => [k, Number(v) || 0])),
      };
    })
    .sort((a, b) => a.mes.localeCompare(b.mes));
  return { dividas, series, grafico, mercado, premissas: { renda: RENDA_BASE, contas: contasTotal, parcelas, teto, extra } };
}

function financePage(notes, home, indexNote) {
  const fin = financeData(notes);
  const dados = JSON.stringify({ fin, resumo: home.resumo, eventos: home.eventos.filter((e) => e.conta) }).replace(/</g, '\\u003c');
  return `
<div class="financas">
  <header class="inicio-head">
    <h1 data-fin-titulo>Finanças</h1>
    <p data-fin-hoje></p>
  </header>
  <section class="teto" data-fin-teto></section>
  <section class="mercado" data-fin-mercado></section>
  <section class="fin-cards" data-fin-cards></section>
  <section class="grafico card-w" aria-labelledby="graf-titulo">
    <div class="graf-head">
      <div><p class="lbl" id="graf-titulo">Dívida mês a mês</p><p class="v big" data-graf-total></p></div>
      <div class="legenda" data-graf-legenda></div>
    </div>
    <div class="graf-scroll"><div class="graf" data-graf></div></div>
    <p class="premissa" data-graf-premissa></p>
  </section>
  <section class="contas-mes">
    <div class="card-w" data-fin-apagar></div>
    <div class="pagas" data-fin-pagas></div>
  </section>
  <noscript><p>Ative o JavaScript para ver o painel.</p></noscript>
</div>
<script type="application/json" id="dados-financas">${dados}</script>
${indexNote ? `<section class="fin-notas"><h2>Notas de finanças</h2><div class="prose">${indexNote.html}</div></section>` : ''}`;
}


const ICONE = {
  'finanças': '<path d="M3 7h15a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path><path d="M3 7l12-3v3"></path><circle cx="16" cy="13" r="1.2"></circle>',
  igreja: '<path d="M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3z"></path><path d="M12 8v6M9 11h6"></path>',
  projetos: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"></path>',
  pessoal: '<path d="M12 21s-7-6.2-7-11a7 7 0 0 1 14 0c0 4.8-7 11-7 11z"></path><circle cx="12" cy="10" r="2.5"></circle>',
};
const icone = (area) => `<span class="ico" aria-hidden="true"><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONE[area]}</svg></span>`;

function homePage(notes) {
  const dados = JSON.stringify(homeData(notes)).replace(/</g, '\\u003c');
  const card = (area, titulo, href, extra = '') => `<a class="tile tile-${area}" href="${href}">
    <div class="tile-top"><span class="tile-name">${icone(area)}${titulo}</span>${extra}</div>
    <div data-tile="${area}"></div>
  </a>`;
  return `
<div class="inicio">
  <header class="inicio-head">
    <h1 data-saudacao>Olá</h1>
    <p data-hoje-linha></p>
  </header>
  <section class="semana" aria-labelledby="semana-titulo">
    <div class="semana-head"><p class="lbl" id="semana-titulo" data-semana-titulo>Esta semana</p><p class="depois" data-depois></p></div>
    <div class="semana-dias" data-semana></div>
  </section>
  <section class="tiles" aria-label="Áreas">
    ${card('finanças', 'Finanças', '/financas/', '<span class="tile-link">ver painel →</span>')}
    ${card('igreja', 'Igreja', '/igreja/')}
    ${card('projetos', 'Projetos', '/projetos/')}
    ${card('pessoal', 'Pessoal', '/pessoal/')}
  </section>
  <noscript><p>Ative o JavaScript para ver o Início.</p></noscript>
</div>
<script type="application/json" id="dados-inicio">${dados}</script>`;
}

// ---------- Uso do PC ----------
// Lê Sistema/Uso do PC.md (gerado por Sistema/Scripts/uso_pc.py). Tudo é calculado no build, com "hoje" = campo
// `atualizado` da nota: o site só muda quando o script publica a nota de novo.
const DIAS_SEM = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];
function horas(m) {
  m = Math.round(m || 0);
  const h = Math.floor(m / 60), r = m % 60;
  return h ? `${h}h${r ? pad(r) : ''}` : `${r} min`;
}

// Card de saúde mental: um nível em 5 cores (soma dos sinais dos últimos 7 dias) e, em "Detalhes", cada sinal com os
// dias que o explicam. Limites combinados com o Mateus em 30/11/2026: [até aqui = dentro, até aqui = atenção, acima = passou].
const SINAIS = [
  { k: 'noites', rotulo: 'Noites depois da 00h', fmt: (v) => `${v}`, lim: [0, 1] },
  { k: 'lazer', rotulo: 'Dias com 2h+ de jogo/YouTube no expediente', fmt: (v) => `${v}`, lim: [0, 0] }, // 1 dia já é vermelho
  { k: 'fora', rotulo: 'Trabalho fora do horário', fmt: horas, lim: [60, 180] },
  { k: 'jogo2h', rotulo: 'Dias com jogo acima de 2h', fmt: (v) => `${v}`, lim: [1, 2] },
  { k: 'longas', rotulo: 'Sessões de 2h+ sem pausa', fmt: (v) => `${v}`, lim: [1, 2] },
];
function saudeMental(dias, hoje, iso, mais) {
  const ult7 = Array.from({ length: 7 }, (_, i) => dias.get(iso(mais(hoje, i - 6)))).filter(Boolean);
  const soma = (k) => ult7.reduce((s, d) => s + (Number(d[k]) || 0), 0);
  const valores = {
    noites: ult7.filter((d) => d.noite).length,
    lazer: ult7.filter((d) => (Number(d['lazer-expediente']) || 0) > 120).length,
    fora: soma('trabalho-fora'),
    jogo2h: ult7.filter((d) => (Number(d.jogos) || 0) > 120).length,
    longas: soma('sessões-longas'),
  };
  // dias que explicam cada sinal (aparecem em "Detalhes")
  const rotDia = (d) => { const dt = new Date(`${d.data}T12:00:00Z`); return `${DIAS_SEM[dt.getUTCDay()]} ${String(d.data).slice(8)}/${String(d.data).slice(5, 7)}`; };
  const porDia = {
    noites: ult7.filter((d) => d.noite).map((d) => `${rotDia(d)}: até ${d.noite}`),
    lazer: ult7.filter((d) => d['lazer-expediente']).map((d) => `${rotDia(d)}: ${horas(d['lazer-expediente'])}${d['lazer-expediente'] > 120 ? ' ⚠' : ''}`),
    fora: ult7.filter((d) => d['trabalho-fora']).map((d) => `${rotDia(d)}: ${horas(d['trabalho-fora'])}`),
    jogo2h: ult7.filter((d) => (Number(d.jogos) || 0) > 120).map((d) => `${rotDia(d)}: ${horas(d.jogos)}`),
    longas: ult7.filter((d) => d['sessões-longas']).map((d) => `${rotDia(d)}: ${d['sessões-longas']}`),
  };
  // cada sinal: 0 (dentro), 1 (atenção), 2 (passou); a soma (0 a 10) vira um de 5 níveis
  const pontos = (s) => (valores[s.k] <= s.lim[0] ? 0 : valores[s.k] <= s.lim[1] ? 1 : 2);
  const avaliados = SINAIS.map((s) => ({ ...s, v: valores[s.k], p: pontos(s) }));
  const total = avaliados.reduce((t, s) => t + s.p, 0);
  const n = total === 0 ? 1 : total <= 2 ? 2 : total <= 4 ? 3 : total <= 6 ? 4 : 5;
  const nome = ['Semana equilibrada', 'Uso leve', 'Uso moderado', 'Uso alto', 'Uso excessivo'][n - 1];
  const medidor = [1, 2, 3, 4, 5].map((i) => `<i class="n${i}${i <= n ? ' on' : ''}"></i>`).join('');
  const linhas = avaliados.map((s) => `<li class="n${[1, 3, 5][s.p]}">
      <div class="sinal-topo"><i aria-hidden="true"></i><span>${s.rotulo}</span><b>${s.fmt(s.v)}</b></div>
      <p>${porDia[s.k].length ? porDia[s.k].map(escapeHtml).join(' · ') : 'nenhum dia'}</p>
    </li>`).join('');
  return `<section class="card-w saude" aria-labelledby="saude-titulo">
    <details>
      <summary>
        <span class="saude-txt"><span class="lbl" id="saude-titulo">Saúde mental · últimos 7 dias</span><span class="nivel n${n}">${nome}</span></span>
        <span class="medidor" aria-hidden="true">${medidor}</span>
        <span class="mais">Detalhes</span>
      </summary>
      <ul class="sinais">${linhas}</ul>
    </details>
  </section>`;
}

// ---------- Dia a dia: cada dia é uma linha de 0h a 24h (trabalho em cima, jogo/YouTube embaixo), agrupada por semana ----------
const FERIADOS_USO = { '2026-11-02': 'Finados', '2026-11-20': 'Consciência Negra', '2026-12-25': 'Natal', '2027-01-01': 'Ano-novo' }; // igual a FERIADOS em uso_pc.py
const hm = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;
const lerBlocos = (s) => (s ? String(s).split(' ').map((p) => p.split('-').map((t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; })) : []);
const duracao = (bs) => bs.reduce((t, [a, z]) => t + z - a, 0);
// cor por jogo (escolhida pelo Mateus); o resto fica cinza
const corJogo = (nome) => (/counter-strike|aim ?lab/i.test(nome) ? 'j-laranja' : /lego/i.test(nome) ? 'j-azul' : /super auto pets/i.test(nome) ? 'j-verde' : 'j-cinza');
const MESES_CURTOS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun', 'jul', 'ago', 'set', 'out', 'nov', 'dez'];

function diaADia(dias, doMes, hojeIso, D) {
  const pct = (m) => (100 * m / 1440).toFixed(3);
  const bloco = (a, z, cls, rotulo) => `<span class="db ${cls}${a > 1000 ? ' fim' : ''}" style="left:${pct(a)}%;width:${Math.max(0.3, (100 * (z - a) / 1440)).toFixed(3)}%" tabindex="0"><em>${escapeHtml(rotulo)} · ${hm(a)}–${hm(z)}</em></span>`;
  const grade = Array.from({ length: 11 }, (_, i) => `<i style="left:${pct((i + 1) * 120)}%"></i>`).join('');
  const linhas = doMes.map((s) => {
    const d = dias.get(s), b = d?.blocos ?? {}, dt = D(s), dow = dt.getUTCDay(), futuro = s > hojeIso;
    const feriado = FERIADOS_USO[s];
    const folga = dow === 0 || dow === 6 || feriado;
    const fimServico = folga ? 0 : dow === 5 ? 12 * 60 : 18 * 60; // sexta só até 12h
    const trab = lerBlocos(b.trabalho), teams = lerBlocos(b.teams), yt = lerBlocos(b.youtube);
    const jogos = Object.entries(b.jogos ?? {}).map(([nome, txt]) => [nome, lerBlocos(txt)]);
    const minTrab = duracao(trab) + duracao(teams);
    const minJogo = jogos.reduce((t, [, bs]) => t + duracao(bs), 0) + duracao(yt);
    const cima = [...trab.map(([a, z]) => bloco(a, z, 'tr-ts', 'Terminal (TS)')), ...teams.map(([a, z]) => bloco(a, z, 'tr-teams', 'Teams'))].join('');
    const baixo = [...jogos.flatMap(([nome, bs]) => bs.map(([a, z]) => bloco(a, z, corJogo(nome), nome))), ...yt.map(([a, z]) => bloco(a, z, 'j-yt', 'YouTube'))].join('');
    const barra = (m, cls) => `<span class="dd-tot"><span class="dd-trilho"><i class="${cls}" style="width:${Math.min(100, 100 * m / 600).toFixed(1)}%"></i></span><b>${m ? horas(m) : '—'}</b></span>`;
    return {
      s, dow, minTrab, minJogo,
      html: `<div class="dd-dia${folga ? ' folga' : ''}${futuro ? ' futuro' : ''}${s === hojeIso ? ' hoje' : ''}">
        <span class="dd-rot"><span>${DIAS_SEM[dow]}</span><b>${s.slice(8)}</b></span>
        <div class="dd-trilha">
          ${fimServico ? `<div class="dd-servico" style="left:${pct(480)}%;width:${pct(fimServico - 480)}%"></div>` : ''}
          ${grade}${feriado ? `<span class="dd-feriado">${feriado}</span>` : ''}
          <div class="dd-cima">${cima}</div><div class="dd-baixo">${baixo}</div>
        </div>
        ${barra(minTrab, 'tr-ts')}${barra(minJogo, 'tr-lazer')}
      </div>`,
    };
  });
  // semanas começando na segunda
  const semanas = [];
  for (const l of linhas) {
    if (!semanas.length || l.dow === 1) semanas.push([]);
    semanas.at(-1).push(l);
  }
  const corpo = semanas.map((sem) => {
    const [a, z] = [sem[0].s, sem.at(-1).s];
    const mes = MESES_CURTOS[Number(a.slice(5, 7)) - 1];
    const rotulo = a === z ? `Dia ${Number(a.slice(8))} ${mes}` : `Semana ${Number(a.slice(8))}–${Number(z.slice(8))} ${mes}`;
    const t = sem.reduce((x, l) => x + l.minTrab, 0), j = sem.reduce((x, l) => x + l.minJogo, 0);
    return `<div class="dd-semana"><span>${rotulo}</span><b class="c-trab">${t ? horas(t) : '—'}</b><b class="c-jogo">${j ? horas(j) : '—'}</b></div>${sem.map((l) => l.html).join('')}`;
  }).join('');
  const eixo = Array.from({ length: 13 }, (_, i) => `<span style="left:${pct(i * 120)}%">${i * 2}h</span>`).join('');
  return `<div class="legenda dd-legenda"><span><i class="tr-ts"></i>Terminal (TS)</span><span><i class="tr-teams"></i>Teams</span><span><i class="j-laranja"></i>Counter-Strike 2 / Aimlabs</span><span><i class="j-verde"></i>Super Auto Pets</span><span><i class="j-azul"></i>LEGO City Undercover</span><span><i class="j-yt"></i>YouTube</span><span><i class="j-cinza"></i>Outros jogos</span></div>
    <div class="dd-scroll"><div class="dd">
      <div class="dd-cab"><span></span><div class="dd-eixo">${eixo}</div><span>Trabalho</span><span>Jogo</span></div>
      ${corpo}
    </div></div>`;
}

function usoPage(nota) {
  const head = (sub) => `<header class="inicio-head"><h1>Uso do PC</h1>${sub ? `<p>${sub}</p>` : ''}</header>`;
  if (!nota?.data?.dias?.length) return `<div class="uso">${head()}<p>Sem dados ainda.</p></div>`;
  const dias = new Map(nota.data.dias.map((d) => [String(d.data), d]));
  // jogo com menos de 17 min no mês foi só uma olhada: sai dos dados daquele mês (totais, card e gráfico)
  const chave = (d, j) => `${String(d.data).slice(0, 7)}|${j}`;
  const noMes = {};
  for (const d of dias.values()) for (const [j, m] of Object.entries(d['por-jogo'] ?? {})) noMes[chave(d, j)] = (noMes[chave(d, j)] ?? 0) + m;
  for (const d of dias.values()) {
    for (const j of Object.keys(d['por-jogo'] ?? {})) {
      if (noMes[chave(d, j)] < 17) {
        delete d['por-jogo'][j];
        if (d.blocos?.jogos) delete d.blocos.jogos[j];
      }
    }
    // jogos = tempo com o jogo aberto (Steam), o mesmo do gráfico dia a dia
    if (d['por-jogo']) d.jogos = Object.values(d['por-jogo']).reduce((a, b) => a + b, 0);
  }
  const [hojeIso, hora = ''] = String(nota.data.atualizado).split(' ');
  const D = (iso) => new Date(`${iso}T12:00:00Z`);
  const iso = (dt) => dt.toISOString().slice(0, 10);
  const mais = (dt, k) => new Date(dt.getTime() + k * 864e5);
  const hoje = D(hojeIso);
  const soma = (lista, k) => lista.reduce((s, d) => s + (Number(d?.[k]) || 0), 0);
  const coletados = (lista) => lista.filter((d) => d.fonte === undefined);
  const inicioColeta = [...dias.values()].find((d) => d.fonte === undefined)?.data;
  const dataCurta = (s) => `${String(s).slice(8, 10)}/${String(s).slice(5, 7)}`;

  // semanas de segunda a domingo
  const seg = mais(hoje, -((hoje.getUTCDay() + 6) % 7));
  const semana = (k) => Array.from({ length: 7 }, (_, i) => dias.get(iso(mais(seg, i + 7 * k)))).filter(Boolean);
  const [sem, ant] = [semana(0), semana(-1)];
  const hojeD = dias.get(hojeIso);
  const tile = (lbl, v, sub) => `<div class="card-w"><p class="lbl">${lbl}</p><p class="v big">${v}</p>${sub ? `<p class="sub">${sub}</p>` : ''}</div>`;
  const vsAnt = (k, lista) => (lista.length ? `semana passada: ${horas(soma(lista, k))}` : '');
  const desde = inicioColeta && inicioColeta > iso(seg) ? `contando desde ${dataCurta(inicioColeta)}` : '';
  const tiles = [
    tile('Hoje no PC', hojeD && hojeD.fonte === undefined ? horas(hojeD.ativo) : '—', hojeD?.início ? `das ${hojeD.início} às ${hojeD.fim}` : ''),
    tile('Esta semana', horas(soma(coletados(sem), 'ativo')), desde || vsAnt('ativo', coletados(ant))),
    tile('YouTube na semana', horas(soma(coletados(sem), 'youtube')), desde || vsAnt('youtube', coletados(ant))),
    tile('Jogos na semana', horas(soma(sem, 'jogos')), vsAnt('jogos', ant)),
  ].join('');

  const ym = hojeIso.slice(0, 7);
  const doMes = Array.from({ length: lastDay(ym) }, (_, i) => `${ym}-${pad(i + 1)}`);
  const mes = doMes.map((s) => dias.get(s)).filter(Boolean);
  const nomeMes = ['janeiro', 'fevereiro', 'março', 'abril', 'maio', 'junho', 'julho', 'agosto', 'setembro', 'outubro', 'novembro', 'dezembro'][Number(ym.slice(5)) - 1];
  const decorridos = Number(hojeIso.slice(8));
  const grafico = diaADia(dias, doMes, hojeIso, D);

  // jogos no mês
  const porJogo = {};
  for (const d of mes) for (const [nome, m] of Object.entries(d['por-jogo'] ?? {})) porJogo[nome] = (porJogo[nome] ?? 0) + m;
  const jogos = Object.entries(porJogo).sort((a, b) => b[1] - a[1]);
  const maiorJogo = mes.reduce((a, d) => ((d.jogos ?? 0) > (a?.jogos ?? 0) ? d : a), null);
  const diasJogando = mes.filter((d) => d.jogos).length;
  const listaJogos = jogos.map(([nome, m]) => `<li><span>${escapeHtml(nome)}</span><span class="trilho"><i style="width:${(100 * m / jogos[0][1]).toFixed(1)}%"></i></span><b>${horas(m)}</b></li>`).join('');

  // YouTube no mês (só dias coletados)
  const yt = coletados(mes);
  const maiorYt = yt.reduce((a, d) => ((d.youtube ?? 0) > (a?.youtube ?? 0) ? d : a), null);
  const ytCorpo = yt.length
    ? `<p class="v big">${horas(soma(yt, 'youtube'))}</p>
       <p class="sub">média de ${horas(soma(yt, 'youtube') / yt.length)} por dia em ${yt.length} ${yt.length === 1 ? 'dia' : 'dias'} medidos${maiorYt?.youtube ? ` · maior dia: ${dataCurta(maiorYt.data)}, ${horas(maiorYt.youtube)}` : ''}</p>`
    : `<p class="v big">—</p><p class="sub">${inicioColeta ? `contando desde ${dataCurta(inicioColeta)}` : 'começa a contar quando o coletor rodar'}</p>`;

  return `
<div class="uso">
  ${head(`${dataCurta(hojeIso)}${hora ? `, atualizado às ${hora}` : ''}`)}
  ${saudeMental(dias, hoje, iso, mais)}
  <section class="uso-tiles">${tiles}</section>
  <section class="card-w" aria-labelledby="dd-titulo">
    <p class="lbl" id="dd-titulo">${nomeMes[0].toUpperCase() + nomeMes.slice(1)}, dia a dia</p>
    <p class="sub">Cada linha é um dia. Em cima, trabalho; embaixo, jogo e YouTube. A faixa clara é o horário de serviço (seg–qui 8h–18h, sex 8h–12h). Passe o mouse num bloco para ver o horário.</p>
    ${grafico}
    <p class="sub">Fins de semana e feriados com fundo cinza. Barras à direita: total do dia (escala até 10h). Terminal pelas conversas do Claude nas pastas da TS; jogos pelo tempo com o jogo aberto (Steam); Teams e YouTube só desde ${inicioColeta ? dataCurta(inicioColeta) : 'o início da coleta'}.</p>
  </section>
  <section class="uso-dupla">
    <div class="card-w">
      <p class="lbl">Jogos em ${nomeMes}</p>
      <p class="v big">${horas(soma(mes, 'jogos'))}</p>
      <p class="sub">média de ${horas(soma(mes, 'jogos') / decorridos)} por dia · jogou em ${diasJogando} de ${decorridos} dias${maiorJogo ? ` · maior dia: ${dataCurta(maiorJogo.data)}, ${horas(maiorJogo.jogos)}` : ''}</p>
      ${listaJogos ? `<ul class="uso-jogos">${listaJogos}</ul>` : ''}
    </div>
    <div class="card-w">
      <p class="lbl">YouTube em ${nomeMes}</p>
      ${ytCorpo}
    </div>
  </section>
</div>`;
}

const notFound = () => `<header class="note-header"><h1>Página não encontrada</h1></header><p><a href="/">← Início</a></p>`;

// ---------- build ----------

async function writePage(url, html) {
  const file = url.endsWith('/') ? path.join(OUT, url, 'index.html') : path.join(OUT, url);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, html);
}

async function build() {
  if (!existsSync(VAULT)) throw new Error(`Vault não encontrado: ${VAULT}`);

  if (existsSync(path.join(VAULT, ANEXOS))) {
    for (const rel of await walk(path.join(VAULT, ANEXOS))) attachments.set(nfc(path.basename(rel)), rel);
  }
  const notes = await loadNotes();
  LINKS = new Map();
  for (const n of notes) if (!LINKS.has(n.name)) LINKS.set(n.name, n);
  for (const n of notes) n.html = renderMarkdown(n, notes);

  const indexes = new Map(notes.filter((n) => n.isIndex).map((n) => [n.section, n]));

  await rm(OUT, { recursive: true, force: true });
  await mkdir(path.join(OUT, 'assets'), { recursive: true });
  const css = await readFile(path.join(SRC, 'styles.css'), 'utf8');
  const js = await readFile(path.join(SRC, 'app.js'), 'utf8');
  const assets = { css: `/assets/styles.css?v=${hash(css)}`, js: `/assets/app.js?v=${hash(js)}` };
  await writeFile(path.join(OUT, 'assets', 'styles.css'), css);
  await writeFile(path.join(OUT, 'assets', 'app.js'), js);
  await copyFile(path.join(SRC, 'icon.svg'), path.join(OUT, 'icon.svg'));
  for (const f of ['apple-touch-icon.png', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png']) await copyFile(path.join(SRC, f), path.join(OUT, f));
  // Manifesto: permite instalar o site como app (Windows, Android). Fica fora da senha (ver src/worker.js).
  await writeFile(path.join(OUT, 'manifest.webmanifest'), JSON.stringify({
    name: 'cortex', short_name: 'cortex', lang: 'pt-BR', start_url: '/', scope: '/', display: 'standalone',
    background_color: '#121314', theme_color: '#121314',
    icons: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png' },
      { src: '/icon-maskable-512.png', sizes: '512x512', type: 'image/png', purpose: 'maskable' },
    ],
  }, null, 2));
  for (const name of usedAttachments) {
    const rel = attachments.get(name);
    const dest = path.join(OUT, 'anexos', rel);
    await mkdir(path.dirname(dest), { recursive: true });
    await copyFile(path.join(VAULT, ANEXOS, rel), dest);
  }

  const pages = new Map();
  pages.set('/', layout({ title: '', current: 'Início', assets, content: homePage(notes) }));
  const notaUso = notes.find((n) => n.section === 'Sistema' && n.name === 'Uso do PC');
  pages.set('/uso/', layout({ title: 'Uso do PC', current: 'Uso do PC', assets, content: usoPage(notaUso) }));
  for (const s of SECTIONS) {
    if (indexes.has(s)) continue;
    const url = `/${slugify(s)}/`;
    pages.set(url, layout({ title: s, current: s, assets, content: `<header class="note-header"><h1>${s}</h1></header>${sectionList(s, notes)}` }));
  }
  for (const n of notes) {
    if (pages.has(n.url)) console.warn(`  URL repetida: ${n.url} (${n.name})`);
    const current = SECTIONS.includes(n.section) ? n.section : '';
    // A página de Finanças é o painel (F2), com as tabelas da nota principal embaixo
    const content = n.isIndex && n.section === 'Finanças' ? financePage(notes, homeData(notes), n) : notePage(n, indexes.get(n.section));
    pages.set(n.url, layout({ title: n.title, current, assets, content }));
  }
  pages.set('/404.html', layout({ title: 'Página não encontrada', assets, content: notFound() }));
  for (const [url, html] of pages) await writePage(url, html);

  console.log(`✓ ${notes.length} notas, ${pages.size} páginas, ${usedAttachments.size} anexos`);
}

await build();
