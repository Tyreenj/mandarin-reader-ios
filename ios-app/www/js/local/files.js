// Files going in and out: vocabulary lists (word_import.py) and EPUB books (epub.py), both read
// on this device.
(function () {
  const CJK = '\\u3400-\\u4dbf\\u4e00-\\u9fff';
  const CJK_RUN = new RegExp(`[${CJK}]+`);
  const ONLY_CJK = new RegExp(`^[${CJK}]+$`);
  const problem = (message, status) => new Local.Problem(status || 400, message);

  // ================= vocabulary lists =================
  const MAX_ROWS = 20000;
  // Comma or tab separated values, with quoted cells.
  function parseTable(textIn, delimiter) {
    const table = [];
    let row = [], cell = '', quoted = false, started = false;
    const endCell = () => { row.push(cell); cell = ''; started = false; };
    const endRow = () => { endCell(); table.push(row); row = []; };
    for (let i = 0; i < textIn.length; i++) {
      const c = textIn[i];
      if (quoted) {
        if (c !== '"') cell += c;
        else if (textIn[i + 1] === '"') { cell += '"'; i++; }
        else quoted = false;
      } else if (c === '"' && !started) { quoted = true; started = true; }
      else if (c === delimiter) endCell();
      else if (c === '\n' || c === '\r') { if (c === '\r' && textIn[i + 1] === '\n') i++; endRow(); }
      else { cell += c; started = true; }
      if (cell.length > 1000000) throw problem('Could not read that file: a cell is too long.');
    }
    if (cell || row.length || quoted) endRow();
    return table;
  }
  const decoder = () => document.createElement('textarea');
  function unescapeHtml(value) {
    if (!value.includes('&')) return value;
    const box = decoder();
    box.innerHTML = value.replace(/</g, '&lt;');
    return box.value;
  }
  const stripMarkup = (cell) => Local.clean(unescapeHtml(cell.replace(/<br\s*\/?>/gi, ' ').replace(/<[^<>]*>/g, ''))).trim();
  // Exports put ' before text a spreadsheet would run as a formula.
  const unguard = (cell) => (cell.length > 1 && cell[0] === "'" && '=+-@'.includes(cell[1]) ? cell.slice(1) : cell);
  const time = (value) => {
    if (!value) return null;
    const withZone = /(Z|[+-]\d\d:?\d\d)$/i.test(value) ? value : value + (value.includes('T') ? 'Z' : '');
    const t = Date.parse(withZone);
    return Number.isNaN(t) ? null : new Date(t).toISOString();
  };

  function backupRows(header, table) {
    const rows = [];
    let invalid = 0;
    for (const cells of table) {
      if (cells.length === 1 && !cells[0]) continue;      // an empty line
      const r = {};
      header.forEach((name, i) => { if (name) r[name] = unguard((cells[i] || '').trim()); });
      const hanzi = r.hanzi || '';
      if (!hanzi || hanzi.length > 32 || !CJK_RUN.test(hanzi)) { invalid += 1; continue; }
      const row = { hanzi: Local.clean(hanzi) };
      for (const field of ['pinyin', 'definition', 'sentence']) row[field] = Local.clean(r[field] || '');
      const status = r.status || '';
      if (status === 'known' || status === 'learning') row.status = status;
      const due = time(r.due_at);
      const ease = Number(r.ease || 2.5), interval = Number(r.interval_days || 0), reps = Number(r.repetitions || 0);
      if (due && row.status && [ease, interval, reps].every(Number.isFinite)) {      // keeps the review dates
        row.schedule = {
          status, ease: Math.min(5, Math.max(1.3, ease)), interval_days: Math.min(36500, Math.max(0, interval)),
          repetitions: Math.min(1000, Math.max(0, Math.trunc(reps))), due_at: due,
          last_reviewed_at: r.last_reviewed_at ? Local.when(time(r.last_reviewed_at)) : null,
        };
      }
      row.decks = (r.decks || '').split('|').filter((n) => n.trim()).map((n) => Local.clean(n).slice(0, 128));
      rows.push(row);
    }
    return { rows, invalid };
  }

  // Word lists, CSV or tab separated lists, Anki text exports and this app's own CSV backup.
  function parse(textIn) {
    textIn = textIn.replace(/^\ufeff+/, '');
    const lines = textIn.split(/\r\n|[\n\r\u2028\u2029]/).filter((l) => l.trim() && !l.trimStart().startsWith('#'));
    if (!lines.length) return { rows: [], invalid: 0 };
    if (lines.length > MAX_ROWS) throw problem(`Too many lines (limit ${MAX_ROWS}). Split the file and import it in parts.`);
    const sample = lines.slice(0, 50);
    const delimiter = sample.filter((l) => l.includes('\t')).length * 2 > sample.length ? '\t' : ',';
    const first = lines[0].split(delimiter).map((c) => c.trim().toLowerCase());
    if (first.includes('hanzi')) {
      const table = parseTable(textIn.slice(textIn.indexOf(lines[0])), delimiter);
      return backupRows(table[0].map((f) => f.trim().toLowerCase()), table.slice(1));
    }

    const rows = [], seen = new Set();
    let invalid = 0;
    const add = (hanzi, pinyin = '', definition = '') => {
      if (!hanzi || hanzi.length > 32 || seen.has(hanzi)) return;
      seen.add(hanzi);
      rows.push({ hanzi, pinyin: pinyin.slice(0, 128), definition: definition.slice(0, 512) });
    };
    for (const raw of parseTable(lines.join('\n'), delimiter)) {
      const cells = raw.map(stripMarkup).filter(Boolean);
      if (!cells.length) continue;
      // A line made only of Chinese words ("你好 谢谢、再见") is a list of words.
      const listed = cells.flatMap((c) => c.split(/[\s，、；;/|｜]+/)).filter(Boolean);
      if (listed.length && listed.every((w) => ONLY_CJK.test(w))) { listed.forEach((w) => add(w)); continue; }
      const at = cells.findIndex((c) => CJK_RUN.test(c));
      if (at < 0) { invalid += 1; continue; }
      const rest = cells.slice(at + 1).filter((c) => !/^\d+$/.test(c) && !ONLY_CJK.test(c));
      // "爱 ài love" in a single column: the dictionary fills in pinyin and meaning.
      let pinyin = rest[0] || '', definition = rest[1] || '';
      if (pinyin && !definition && (pinyin.includes(';') || pinyin.length > 40)) { definition = pinyin; pinyin = ''; }
      add(cells[at].match(CJK_RUN)[0], pinyin, definition);
    }
    return { rows, invalid };
  }

  const csvCell = (value) => {
    const s = String(value);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const safeCell = (value) => { const s = value == null ? '' : String(value); return /^[=+\-@]/.test(s) ? "'" + s : s; };
  const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#x27;');

  function build(format, list, deckList) {
    const names = new Map();
    for (const deck of deckList) for (const id of deck.words) names.set(id, (names.get(id) || []).concat(deck.name));
    const stamp = new Date().toISOString().slice(0, 10);
    if (format === 'anki') {
      let out = '#separator:tab\n#html:true\n#columns:Front\tBack\tTags\n#tags column:3\n';
      for (const w of list) {
        const back = [w.pinyin, w.definition, w.sentence].filter(Boolean).map((p) => escapeHtml(p.replace(/\s+/g, ' '))).join('<br>');
        const tags = ['mandarin-reader', w.status].concat((names.get(w.id) || []).map((n) => n.replace(/\s+/g, '_'))).join(' ');
        out += `${w.hanzi.replace(/\s+/g, ' ')}\t${back}\t${tags}\n`;
      }
      return { text: out, name: `mandarin-anki-${stamp}.txt`, type: 'text/plain; charset=utf-8' };
    }
    const rows = [['hanzi', 'pinyin', 'definition', 'sentence', 'status', 'ease', 'interval_days', 'repetitions', 'due_at', 'last_reviewed_at', 'decks']];
    for (const w of list) {
      rows.push([...[w.hanzi, w.pinyin, w.definition, w.sentence, w.status].map(safeCell), w.ease, w.interval_days, w.repetitions,
        w.due_at || '', w.last_reviewed_at || '', safeCell((names.get(w.id) || []).join('|'))]);
    }
    // The first character lets Excel recognise the file as UTF-8.
    return { text: '\ufeff' + rows.map((r) => r.map(csvCell).join(',') + '\r\n').join(''), name: `mandarin-words-${stamp}.csv`, type: 'text/csv; charset=utf-8' };
  }
  window.WordFiles = { parse, build };

  // ================= zip =================
  // Unpacks a "deflate" stream (RFC 1951). Written here because older iPadOS has no built-in way.
  const LENGTH_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
  const LENGTH_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
  const DISTANCE_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
  const DISTANCE_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];
  const ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
  // A Huffman code as "how many codes of each length" and the symbols in code order.
  function code(lengths) {
    const count = new Uint16Array(16), offset = new Uint16Array(16), symbols = new Uint16Array(lengths.length);
    for (const l of lengths) count[l]++;
    count[0] = 0;
    for (let i = 1; i < 16; i++) offset[i] = offset[i - 1] + count[i - 1];
    lengths.forEach((l, s) => { if (l) symbols[offset[l]++] = s; });
    return { count, symbols };
  }
  const FIXED_LITERALS = code(Array.from({ length: 288 }, (_, i) => (i < 144 ? 8 : i < 256 ? 9 : i < 280 ? 7 : 8)));
  const FIXED_DISTANCES = code(Array.from({ length: 30 }, () => 5));

  function inflate(data, size) {
    const out = new Uint8Array(size);
    let at = 0, written = 0, hold = 0, held = 0;
    const damaged = () => problem('The EPUB file is damaged.');
    const bits = (n) => {
      while (held < n) {
        if (at >= data.length) throw damaged();
        hold |= data[at++] << held; held += 8;
      }
      const value = hold & ((1 << n) - 1);
      hold >>>= n; held -= n;
      return value;
    };
    const symbol = (tree) => {
      let value = 0, first = 0, index = 0;
      for (let length = 1; length < 16; length++) {
        value |= bits(1);
        const count = tree.count[length];
        if (value - first < count) return tree.symbols[index + value - first];
        index += count; first = (first + count) << 1; value <<= 1;
      }
      throw damaged();
    };
    let last = 0;
    do {
      last = bits(1);
      const type = bits(2);
      if (type === 0) {
        hold = 0; held = 0;
        if (at + 4 > data.length) throw damaged();
        const n = data[at] | (data[at + 1] << 8);
        at += 4;
        if (at + n > data.length || written + n > size) throw damaged();
        out.set(data.subarray(at, at + n), written);
        at += n; written += n;
        continue;
      }
      if (type === 3) throw damaged();
      let literals = FIXED_LITERALS, distances = FIXED_DISTANCES;
      if (type === 2) {
        const nl = bits(5) + 257, nd = bits(5) + 1, nc = bits(4) + 4;
        const codeLengths = new Array(19).fill(0);
        for (let i = 0; i < nc; i++) codeLengths[ORDER[i]] = bits(3);
        const lengthCode = code(codeLengths), lengths = [];
        while (lengths.length < nl + nd) {
          const s = symbol(lengthCode);
          if (s < 16) lengths.push(s);
          else {
            const value = s === 16 ? lengths[lengths.length - 1] : 0;
            if (value === undefined) throw damaged();
            let repeat = s === 16 ? 3 + bits(2) : s === 17 ? 3 + bits(3) : 11 + bits(7);
            while (repeat--) lengths.push(value);
          }
        }
        literals = code(lengths.slice(0, nl)); distances = code(lengths.slice(nl, nl + nd));
      }
      for (;;) {
        const s = symbol(literals);
        if (s === 256) break;
        if (s < 256) { if (written >= size) throw damaged(); out[written++] = s; continue; }
        const l = s - 257;
        if (l >= 29) throw damaged();
        let n = LENGTH_BASE[l] + bits(LENGTH_EXTRA[l]);
        const d = symbol(distances);
        if (d >= 30) throw damaged();
        const back = DISTANCE_BASE[d] + bits(DISTANCE_EXTRA[d]);
        if (back > written || written + n > size) throw damaged();
        while (n--) { out[written] = out[written - back]; written++; }
      }
    } while (!last);
    if (written !== size) throw damaged();
    return out;
  }

  const MAX_DOC = 8 * 1024 * 1024, MAX_TOTAL = 60 * 1024 * 1024, MAX_CHAPTERS = 2000, PART_CHARS = 3000;
  // The files in a zip, by name; each is unpacked only when asked for.
  function openZip(bytes) {
    const invalid = () => problem("That file isn't a valid EPUB.");
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    let end = -1;
    for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 66000); i--) {
      if (view.getUint32(i, true) === 0x06054b50) { end = i; break; }
    }
    if (end < 0) throw invalid();
    const count = view.getUint16(end + 10, true);
    let at = view.getUint32(end + 16, true);
    // Some tools put data in front of the zip; the directory's position tells by how much.
    const shift = end - view.getUint32(end + 12, true) - at;
    at += shift;
    const entries = new Map(), lower = new Map();
    const names = new TextDecoder('utf-8');
    for (let i = 0; i < count; i++) {
      if (at + 46 > bytes.length || view.getUint32(at, true) !== 0x02014b50) throw invalid();
      const nameLength = view.getUint16(at + 28, true);
      const name = names.decode(bytes.subarray(at + 46, at + 46 + nameLength));
      entries.set(name, {
        flags: view.getUint16(at + 8, true), method: view.getUint16(at + 10, true), packed: view.getUint32(at + 20, true),
        size: view.getUint32(at + 24, true), header: view.getUint32(at + 42, true) + shift,
      });
      lower.set(name.toLowerCase(), name);
      at += 46 + nameLength + view.getUint16(at + 30, true) + view.getUint16(at + 32, true);
    }
    let total = 0;
    const find = (path) => (entries.has(path) ? path : lower.get(path.toLowerCase()));
    function read(path) {
      const name = find(path);
      if (!name) throw problem(`The EPUB is missing a file it refers to (${path.split('/').pop()}).`);
      const e = entries.get(name);
      total += e.size;
      if (e.size > MAX_DOC || total > MAX_TOTAL) throw problem('This book is too large to import.');
      if (e.flags & 1) throw problem("This EPUB is encrypted and can't be imported.");
      const damaged = problem('The EPUB file is damaged.');
      if (e.header + 30 > bytes.length || view.getUint32(e.header, true) !== 0x04034b50) throw damaged;
      const start = e.header + 30 + view.getUint16(e.header + 26, true) + view.getUint16(e.header + 28, true);
      const packed = bytes.subarray(start, start + e.packed);
      if (packed.length !== e.packed) throw damaged;
      if (e.method === 0) return packed;
      if (e.method === 8) return inflate(packed, e.size);
      throw damaged;
    }
    return { find, read };
  }

  // ================= EPUB =================
  function decode(bytes) {
    if ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff)) {
      return new TextDecoder(bytes[0] === 0xff ? 'utf-16le' : 'utf-16be').decode(bytes);
    }
    const head = String.fromCharCode(...bytes.subarray(0, 600));
    const declared = head.match(/(?:encoding|charset)\s*=\s*["']?([A-Za-z0-9_-]+)/);
    for (let encoding of [declared && declared[1], 'utf-8', 'gb18030', 'big5']) {
      if (!encoding) continue;
      if (/^(gb2312|gbk)$/i.test(encoding)) encoding = 'gb18030';
      try { return new TextDecoder(encoding, { fatal: true }).decode(bytes); } catch (e) {}
    }
    return new TextDecoder('utf-8').decode(bytes);
  }
  function parseXml(archive, path) {
    const source = decode(archive.read(path));
    if (source.includes('<!ENTITY')) throw problem('The EPUB contains unsupported XML.');
    const doc = new DOMParser().parseFromString(source.replace(/^\ufeff/, '').trimStart(), 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) throw problem('The EPUB file is damaged (unreadable index).');
    return doc;
  }
  const all = (node) => [...node.getElementsByTagName('*')];
  const local = (element) => element.localName;
  // An href from the file `base` as [path in the zip, fragment].
  function resolve(base, href) {
    const hash = href.indexOf('#');
    const raw = hash < 0 ? href : href.slice(0, hash);
    const unquote = (s) => { try { return decodeURIComponent(s); } catch (e) { return s; } };
    let full = base;
    if (raw) {
      const parts = [];
      for (const part of (base.split('/').slice(0, -1).join('/') + '/' + unquote(raw)).split('/')) {
        if (part === '..') parts.pop(); else if (part && part !== '.') parts.push(part);
      }
      full = parts.join('/');
    }
    return [full.replace(/^\/+/, ''), unquote(hash < 0 ? '' : href.slice(hash + 1))];
  }

  const BLOCKS = new Set(['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'blockquote', 'br', 'tr', 'table', 'section',
    'article', 'aside', 'pre', 'dt', 'dd', 'figcaption', 'ul', 'ol', 'hr', 'body']);
  const SKIP = new Set(['script', 'style', 'head', 'title', 'rt', 'rp', 'svg', 'math', 'template']);
  // Full-width text and punctuation: a line break in the source must not become a space between these.
  const WIDE = '[\\u3400-\\u4dbf\\u4e00-\\u9fff\\u3000-\\u303f\\uff00-\\uffef\\u2018-\\u201f\\u2026\\u2014]';
  const JOIN = new RegExp(`(?<=${WIDE})[ \\t]*[\\r\\n][ \\t\\r\\n]*(?=${WIDE})`, 'g');

  function document_(source) {
    // Proper XHTML first; looser files are read the way a browser would.
    const strict = new DOMParser().parseFromString(source.replace(/^\ufeff/, '').trimStart(), 'application/xhtml+xml');
    if (!strict.getElementsByTagName('parsererror').length) return strict;
    return new DOMParser().parseFromString(source, 'text/html');
  }
  // The text of a chapter file as paragraphs, split where the table of contents points into it.
  function extract(source, anchors) {
    const sections = [{ title: null, paragraphs: [], heading: null }];
    let buffer = '', inHeading = false;
    const flush = () => {
      const value = buffer.replace(JOIN, '').replace(/[ \t\r\n\u00a0\u3000]+/g, ' ').trim();
      buffer = '';
      if (!value) return;
      const section = sections[sections.length - 1];
      if (inHeading && !section.heading) section.heading = value;
      section.paragraphs.push(value);
    };
    // Walked with a list rather than recursion: badly made books can nest very deeply.
    const stack = [{ node: document_(source), leaving: false }];
    while (stack.length) {
      const { node, leaving } = stack.pop();
      if (node.nodeType === 3 || node.nodeType === 4) { buffer += node.nodeValue; continue; }
      const tag = node.nodeType === 1 ? node.localName.toLowerCase() : '';
      const heading = tag === 'h1' || tag === 'h2' || tag === 'h3';
      if (leaving) {
        if (BLOCKS.has(tag)) { flush(); if (heading) inHeading = false; }
        continue;
      }
      if (tag) {
        const anchor = node.getAttribute('id') || (tag === 'a' ? node.getAttribute('name') : null);
        if (anchor && anchors.has(anchor)) {
          flush();
          sections.push({ title: anchors.get(anchor), paragraphs: [], heading: null });
          anchors.delete(anchor);
        }
        if (SKIP.has(tag)) continue;
        if (BLOCKS.has(tag)) { flush(); if (heading) inHeading = true; }
        stack.push({ node, leaving: true });
      } else if (node.nodeType !== 9 && node.nodeType !== 11) continue;
      for (let i = node.childNodes.length - 1; i >= 0; i--) stack.push({ node: node.childNodes[i], leaving: false });
    }
    flush();
    return sections;
  }

  const FONT_ONLY = new Set(['http://www.idpf.org/2008/embedding', 'http://ns.adobe.com/pdf/enc#RC']);
  function checkDrm(archive, spine) {
    if (!archive.find('META-INF/encryption.xml')) return;
    for (const block of all(parseXml(archive, 'META-INF/encryption.xml'))) {
      if (local(block) !== 'EncryptedData') continue;
      let method = '', uri = '';
      for (const child of all(block)) {
        if (local(child) === 'EncryptionMethod') method = child.getAttribute('Algorithm') || '';
        else if (local(child) === 'CipherReference') uri = resolve('', child.getAttribute('URI') || '')[0];
      }
      if (!FONT_ONLY.has(method) && spine.has(uri)) {
        throw problem("This book is copy-protected (DRM), so its text can't be imported. Only DRM-free EPUB files work.");
      }
    }
  }

  // [path, fragment, title] from the EPUB 3 contents page or the EPUB 2 NCX.
  function readContents(archive, manifest, spineElement) {
    const entries = [];
    const items = [...manifest.values()];
    const nav = items.find((m) => m.properties.split(/\s+/).includes('nav'));
    if (nav && archive.find(nav.path)) {
      const source = decode(archive.read(nav.path));
      const block = source.match(/<nav\b[^>]*epub:type\s*=\s*["'][^"']*\btoc\b[^>]*>([\s\S]*?)<\/nav>/i) || source.match(/<nav\b[^>]*>([\s\S]*?)<\/nav>/i);
      if (block) {
        for (const [, href, label] of block[1].matchAll(/<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
          const title = extract(`<div>${label}</div>`, new Map()).flatMap((s) => s.paragraphs).join(' ');
          if (title) entries.push([...resolve(nav.path, href.replace(/&amp;/g, '&')), title]);
        }
      }
    }
    if (entries.length) return entries;
    const ncx = manifest.get(spineElement.getAttribute('toc') || '') || items.find((m) => m.type === 'application/x-dtbncx+xml');
    if (ncx && archive.find(ncx.path)) {
      for (const point of all(parseXml(archive, ncx.path))) {
        if (local(point) !== 'navPoint') continue;
        let title = '', href = '';
        for (const child of point.children) {
          if (local(child) === 'navLabel') title = child.textContent.trim();
          else if (local(child) === 'content') href = child.getAttribute('src') || '';
        }
        if (title && href) entries.push([...resolve(ncx.path, href), title]);
      }
    }
    return entries;
  }

  // Groups paragraphs into parts short enough for the reader to stay quick.
  function splitLong(paragraphs) {
    const pieces = [];
    for (let paragraph of paragraphs) {
      while (paragraph.length > PART_CHARS) {
        const window_ = paragraph.slice(0, PART_CHARS);
        let cut = Math.max(...[...'。！？!?；;'].map((m) => window_.lastIndexOf(m))) + 1;
        if (cut < PART_CHARS / 3) cut = PART_CHARS;
        pieces.push(paragraph.slice(0, cut));
        paragraph = paragraph.slice(cut);
      }
      if (paragraph) pieces.push(paragraph);
    }
    const parts = [];
    let current = [], size = 0;
    for (const piece of pieces) {
      if (current.length && size + piece.length > PART_CHARS) { parts.push(current); current = []; size = 0; }
      current.push(piece);
      size += piece.length;
    }
    if (current.length) {
      if (parts.length && size < Math.floor(PART_CHARS / 6)) parts[parts.length - 1].push(...current);   // no tiny last part
      else parts.push(current);
    }
    return parts;
  }

  const tidy = (value) => Local.clean(value.split(/\s+/).filter(Boolean).join(' ')).slice(0, 240);

  function parseEpub(bytes, fallbackTitle) {
    const archive = openZip(bytes);
    const invalid = () => problem("That file isn't a valid EPUB.");
    if (!archive.find('META-INF/container.xml')) throw invalid();
    const rootfile = all(parseXml(archive, 'META-INF/container.xml')).find((e) => local(e) === 'rootfile');
    const opfPath = rootfile && rootfile.getAttribute('full-path');
    if (!opfPath) throw invalid();
    let title = '', author = '', spineElement = null;
    const manifest = new Map(), spine = [];
    for (const element of all(parseXml(archive, opfPath))) {
      const name = local(element), own = (element.textContent || '').trim();
      if (name === 'title' && !title && own) title = own;
      else if (name === 'creator' && !author && own) author = own;
      else if (name === 'item' && element.getAttribute('href')) {
        manifest.set(element.getAttribute('id') || '', { path: resolve(opfPath, element.getAttribute('href'))[0],
          type: element.getAttribute('media-type') || '', properties: element.getAttribute('properties') || '' });
      } else if (name === 'spine') spineElement = element;
    }
    if (!spineElement) throw problem('That EPUB has no reading order.');
    for (const ref of spineElement.children) {
      const item = manifest.get(ref.getAttribute('idref') || '');
      if (item && ref.getAttribute('linear') !== 'no' && !item.properties.split(/\s+/).includes('nav')) spine.push(item.path);
    }
    checkDrm(archive, new Set(spine));

    const contents = readContents(archive, manifest, spineElement);
    const chapters = [];
    for (const path of spine) {
      if (!archive.find(path)) continue;
      const anchors = new Map();
      let fileTitle = null;
      for (const [tocPath, fragment, label] of contents) {
        if (tocPath !== path) continue;
        if (fragment) { if (!anchors.has(fragment)) anchors.set(fragment, label); }
        else if (fileTitle === null) fileTitle = label;
      }
      const sections = extract(decode(archive.read(path)), anchors);
      sections[0].title = fileTitle;
      for (const section of sections) {
        if (!section.paragraphs.length) {
          // A heading with nothing under it still names the text that follows.
          if (section.title) chapters.push({ title: section.title, paragraphs: [] });
          continue;
        }
        // Text without a contents entry continues the previous chapter.
        if (section.title === null && chapters.length && contents.length) chapters[chapters.length - 1].paragraphs.push(...section.paragraphs);
        else chapters.push({ title: section.title || section.heading, paragraphs: section.paragraphs });
      }
    }

    const result = [];
    let pending = null;
    for (const chapter of chapters) {
      const body = chapter.paragraphs.join('\n');
      // Covers, copyright pages, contents lists and the like are left out.
      if ((body.match(new RegExp(`[${CJK}]`, 'g')) || []).length < 20) { pending = chapter.title || pending; continue; }
      const name = chapter.title || pending || `第${result.length + 1}节`;
      pending = null;
      const parts = splitLong(chapter.paragraphs);
      parts.forEach((part, i) => result.push({
        title: tidy(name) + (parts.length > 1 ? `（${i + 1}/${parts.length}）` : ''), text: Local.clean(part.join('\n')),
      }));
      if (result.length > MAX_CHAPTERS) throw problem('This book is too large to import.');
    }
    if (!result.length) throw problem("No Chinese text was found in this book. Scanned or picture-only books can't be imported.");
    return { title: tidy(title || fallbackTitle || 'Untitled book'), author: tidy(author), chapters: result };
  }
  window.Epub = { parse: parseEpub, inflate };

  Local.route('POST', /^\/api\/books\/import$/, async ({ body }) => {
    const file = body.get && body.get('file');
    if (!file) throw problem('Choose an EPUB file.', 422);
    if (file.size > 80 * 1024 * 1024) throw problem('That file is larger than 80 MB.', 413);
    const bytes = new Uint8Array(await file.arrayBuffer());
    let parsed;
    try { parsed = parseEpub(bytes, (file.name || 'book.epub').replace(/\.[^.]*$/, '')); }
    catch (e) {
      if (e instanceof Local.Problem) throw e;
      console.error('[epub]', e);
      throw problem("This EPUB couldn't be read. It may be damaged or use an unusual layout.");
    }
    return Local.addBook(parsed, Local.level(body.get('level')), Local.clean(body.get('tags') || '').slice(0, 256));
  });
})();
