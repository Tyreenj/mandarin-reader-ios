"""Reads a DRM-free EPUB into a list of chapters of plain text (standard library only).

Chapters follow the book's table of contents, including books that keep many chapters in
one file. Very long chapters are split into parts so the reader stays quick.
"""
import io
import posixpath
import re
import zipfile
from html.parser import HTMLParser
from urllib.parse import unquote
from xml.etree import ElementTree

from .access import clean_text

MAX_DOC_BYTES = 8 * 1024 * 1024
MAX_TOTAL_BYTES = 60 * 1024 * 1024
MAX_CHAPTERS = 2000
PART_CHARS = 3000       # longest chapter (or part) in characters

_CJK = "㐀-䶿一-鿿"
_CJK_CHAR = re.compile(f"[{_CJK}]")
# CJK text and full-width punctuation: line breaks in the source must not become spaces between these.
_WIDE = f"[{_CJK}　-〿＀-￯‘-‟…—]"
_JOIN = re.compile(f"(?<={_WIDE})[ \t]*[\r\n][ \t\r\n]*(?={_WIDE})")
_FONT_OBFUSCATION = {"http://www.idpf.org/2008/embedding", "http://ns.adobe.com/pdf/enc#RC"}


class EpubError(ValueError):
    """A problem to show to the user."""


def _local(tag: str) -> str:
    return tag.rsplit("}", 1)[-1]


class _Archive:
    def __init__(self, data: bytes):
        try:
            self.zip = zipfile.ZipFile(io.BytesIO(data))
        except zipfile.BadZipFile:
            raise EpubError("That file isn't a valid EPUB.")
        self.names = {n: n for n in self.zip.namelist()}
        self.lower = {n.lower(): n for n in self.names}
        self.total = 0

    def find(self, path: str):
        return self.names.get(path) or self.lower.get(path.lower())

    def read(self, path: str) -> bytes:
        name = self.find(path)
        if not name:
            raise EpubError(f"The EPUB is missing a file it refers to ({posixpath.basename(path)}).")
        size = self.zip.getinfo(name).file_size
        self.total += size
        if size > MAX_DOC_BYTES or self.total > MAX_TOTAL_BYTES:
            raise EpubError("This book is too large to import.")
        try:
            return self.zip.read(name)
        except RuntimeError:  # password-protected zip entry
            raise EpubError("This EPUB is encrypted and can't be imported.")
        except (zipfile.BadZipFile, NotImplementedError, OSError):
            raise EpubError("The EPUB file is damaged.")

    def xml(self, path: str):
        data = self.read(path)
        if b"<!ENTITY" in data:
            raise EpubError("The EPUB contains unsupported XML.")
        try:
            return ElementTree.fromstring(data)
        except ElementTree.ParseError:
            raise EpubError("The EPUB file is damaged (unreadable index).")


def _resolve(base: str, href: str):
    """Resolve an href from the file `base` into (archive path, fragment)."""
    path, _, fragment = href.partition("#")
    path = unquote(path)
    full = posixpath.normpath(posixpath.join(posixpath.dirname(base), path)) if path else base
    return full.lstrip("/"), unquote(fragment)


def _decode(data: bytes) -> str:
    if data.startswith((b"\xff\xfe", b"\xfe\xff")):
        return data.decode("utf-16", "replace")
    declared = re.search(rb"""(?:encoding|charset)\s*=\s*["']?([A-Za-z0-9_\-]+)""", data[:600])
    candidates = [declared.group(1).decode("ascii")] if declared else []
    for encoding in candidates + ["utf-8-sig", "gb18030", "big5"]:
        if encoding.lower() in ("gb2312", "gbk"):
            encoding = "gb18030"
        try:
            return data.decode(encoding)
        except (UnicodeDecodeError, LookupError):
            continue
    return data.decode("utf-8", "replace")


class _TextExtractor(HTMLParser):
    BLOCKS = {"p", "div", "h1", "h2", "h3", "h4", "h5", "h6", "li", "blockquote", "br", "tr", "table",
              "section", "article", "aside", "pre", "dt", "dd", "figcaption", "ul", "ol", "hr", "body"}
    SKIP = {"script", "style", "head", "title", "rt", "rp", "svg", "math", "template"}
    HEADINGS = {"h1", "h2", "h3"}

    def __init__(self, anchors):
        super().__init__(convert_charrefs=True)
        self.anchors = anchors          # {element id: chapter title} from the table of contents
        self.sections = [{"title": None, "paragraphs": [], "heading": None}]
        self.buffer = []
        self.skipping = []
        self.in_heading = False

    def _flush(self):
        text = "".join(self.buffer)
        self.buffer = []
        text = _JOIN.sub("", text)
        text = re.sub(r"[ \t\r\n\xa0　]+", " ", text).strip()
        if not text:
            return
        section = self.sections[-1]
        if self.in_heading and not section["heading"]:
            section["heading"] = text
        section["paragraphs"].append(text)

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        anchor = attrs.get("id") or (attrs.get("name") if tag == "a" else None)
        if anchor in self.anchors:
            self._flush()
            self.sections.append({"title": self.anchors.pop(anchor), "paragraphs": [], "heading": None})
        if tag in self.SKIP:
            self.skipping.append(tag)
        elif tag in self.BLOCKS:
            self._flush()
            if tag in self.HEADINGS:
                self.in_heading = True

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag in self.SKIP and self.skipping and self.skipping[-1] == tag:
            self.skipping.pop()

    def handle_endtag(self, tag):
        if self.skipping:
            if tag == self.skipping[-1]:
                self.skipping.pop()
            elif tag == "head":        # recover from unbalanced markup
                self.skipping = []
            return
        if tag in self.BLOCKS:
            self._flush()
            if tag in self.HEADINGS:
                self.in_heading = False

    def handle_data(self, data):
        if not self.skipping:
            self.buffer.append(data)

    def result(self):
        self.close()
        self._flush()
        return self.sections


def _check_drm(archive: _Archive, spine_paths):
    if not archive.find("META-INF/encryption.xml"):
        return
    root = archive.xml("META-INF/encryption.xml")
    for block in root.iter():
        if _local(block.tag) != "EncryptedData":
            continue
        method, uri = "", ""
        for child in block.iter():
            if _local(child.tag) == "EncryptionMethod":
                method = child.get("Algorithm", "")
            elif _local(child.tag) == "CipherReference":
                uri = unquote(child.get("URI", "")).lstrip("/")
        if method not in _FONT_OBFUSCATION and uri in spine_paths:
            raise EpubError("This book is copy-protected (DRM), so its text can't be imported. "
                            "Only DRM-free EPUB files work.")


def _read_toc(archive: _Archive, manifest, spine_element):
    """Returns [(path, fragment, title)] from the EPUB 3 nav document or the EPUB 2 NCX."""
    entries = []
    nav = next((m for m in manifest.values() if "nav" in m["properties"].split()), None)
    if nav and archive.find(nav["path"]):
        text = _decode(archive.read(nav["path"]))
        block = re.search(r"<nav\b[^>]*epub:type\s*=\s*[\"'][^\"']*\btoc\b[^>]*>(.*?)</nav>",
                          text, re.S | re.I) or re.search(r"<nav\b[^>]*>(.*?)</nav>", text, re.S | re.I)
        if block:
            for href, label in re.findall(r"<a\b[^>]*\bhref\s*=\s*[\"']([^\"']+)[\"'][^>]*>(.*?)</a>",
                                          block.group(1), re.S | re.I):
                extractor = _TextExtractor({})
                extractor.feed(label)
                title = " ".join(p for s in extractor.result() for p in s["paragraphs"])
                if title:
                    entries.append((*_resolve(nav["path"], href.replace("&amp;", "&")), title))
    if entries:
        return entries
    ncx = manifest.get(spine_element.get("toc", "")) or next(
        (m for m in manifest.values() if m["type"] == "application/x-dtbncx+xml"), None)
    if ncx and archive.find(ncx["path"]):
        for point in archive.xml(ncx["path"]).iter():
            if _local(point.tag) != "navPoint":
                continue
            title, href = "", ""
            for child in point:
                if _local(child.tag) == "navLabel":
                    title = "".join(child.itertext()).strip()
                elif _local(child.tag) == "content":
                    href = child.get("src", "")
            if title and href:
                entries.append((*_resolve(ncx["path"], href), title))
    return entries


def _split_long(paragraphs):
    """Group paragraphs into parts of at most PART_CHARS characters."""
    pieces = []
    for paragraph in paragraphs:
        while len(paragraph) > PART_CHARS:
            window = paragraph[:PART_CHARS]
            cut = max(window.rfind(mark) for mark in "。！？!?；;") + 1
            if cut < PART_CHARS // 3:
                cut = PART_CHARS
            pieces.append(paragraph[:cut])
            paragraph = paragraph[cut:]
        if paragraph:
            pieces.append(paragraph)
    parts, current, size = [], [], 0
    for piece in pieces:
        if current and size + len(piece) > PART_CHARS:
            parts.append(current)
            current, size = [], 0
        current.append(piece)
        size += len(piece)
    if current:
        # avoid a tiny trailing part
        if parts and size < PART_CHARS // 6:
            parts[-1].extend(current)
        else:
            parts.append(current)
    return parts


def parse_epub(data: bytes, fallback_title: str = "Untitled book"):
    archive = _Archive(data)
    if not archive.find("META-INF/container.xml"):
        raise EpubError("That file isn't a valid EPUB.")
    container = archive.xml("META-INF/container.xml")
    opf_path = next((e.get("full-path") for e in container.iter() if _local(e.tag) == "rootfile"), None)
    if not opf_path:
        raise EpubError("That file isn't a valid EPUB.")
    opf = archive.xml(opf_path)

    title, author, manifest, spine, spine_element = "", "", {}, [], None
    for element in opf.iter():
        name = _local(element.tag)
        if name == "title" and not title and element.text:
            title = element.text.strip()
        elif name == "creator" and not author and element.text:
            author = element.text.strip()
        elif name == "item" and element.get("href"):
            manifest[element.get("id", "")] = {
                "path": _resolve(opf_path, element.get("href"))[0],
                "type": element.get("media-type", ""),
                "properties": element.get("properties", ""),
            }
        elif name == "spine":
            spine_element = element
    if spine_element is None:
        raise EpubError("That EPUB has no reading order.")
    for ref in spine_element:
        item = manifest.get(ref.get("idref", ""))
        if item and ref.get("linear", "yes") != "no" and "nav" not in item["properties"].split():
            spine.append(item["path"])
    _check_drm(archive, set(spine))

    toc = _read_toc(archive, manifest, spine_element)
    chapters = []
    for path in spine:
        if not archive.find(path):
            continue
        anchors, file_title = {}, None
        for toc_path, fragment, label in toc:
            if toc_path != path:
                continue
            if fragment:
                anchors.setdefault(fragment, label)
            elif file_title is None:
                file_title = label
        extractor = _TextExtractor(anchors)
        extractor.feed(_decode(archive.read(path)))
        sections = extractor.result()
        sections[0]["title"] = file_title
        for number, section in enumerate(sections):
            if not section["paragraphs"]:
                # A heading-only anchor still names the text that follows it.
                if section["title"]:
                    chapters.append({"title": section["title"], "paragraphs": []})
                continue
            # Text with no table-of-contents entry continues the previous chapter
            # (books are often split into several files per chapter).
            if section["title"] is None and chapters and toc:
                chapters[-1]["paragraphs"].extend(section["paragraphs"])
            else:
                chapters.append({"title": section["title"] or section["heading"],
                                 "paragraphs": section["paragraphs"]})

    result, pending_title = [], None
    for chapter in chapters:
        body = "\n".join(chapter["paragraphs"])
        chinese = len(_CJK_CHAR.findall(body))
        # Skip covers, copyright pages, contents lists and other non-reading pages.
        if chinese < 20:
            pending_title = chapter["title"] or pending_title
            continue
        name = chapter["title"] or pending_title or f"第{len(result) + 1}节"
        pending_title = None
        parts = _split_long(chapter["paragraphs"])
        for i, part in enumerate(parts):
            suffix = f"（{i + 1}/{len(parts)}）" if len(parts) > 1 else ""
            result.append({
                "title": clean_text(" ".join(name.split()))[:240] + suffix,
                "text": clean_text("\n".join(part)),
            })
        if len(result) > MAX_CHAPTERS:
            raise EpubError("This book is too large to import.")
    if not result:
        raise EpubError("No Chinese text was found in this book. Scanned or picture-only books can't be imported.")

    return {
        "title": clean_text(" ".join((title or fallback_title).split()))[:240],
        "author": clean_text(" ".join(author.split()))[:240],
        "chapters": result,
    }
