"""Turn the Confluence guide or editable row exports into routing Sheet rows."""

import csv
import io
import json
import re
from html.parser import HTMLParser
from urllib.parse import urljoin


TAB = "Ticket Assignment Guide"
HEADERS = (
    "Service / heading", "Provisioning owner", "Support owner", "Support method", "Assignment contact",
    "Conditions, exceptions and source notes", "Relevant links", "Source URL", "Source version",
    "Row kind", "Match phrases", "Request type", "Required phrases", "Additional source fields",
)
VOID = {"area", "base", "br", "col", "embed", "hr", "img", "input", "link", "meta", "param", "source", "track", "wbr"}
BLOCK = {"br", "p", "div", "li", "h1", "h2", "h3", "h4", "h5", "h6", "summary"}


class Node:
    def __init__(self, tag, attrs=()):
        self.tag = tag
        self.attrs = dict(attrs)
        self.children = []

    def descendants(self, tag):
        for child in self.children:
            if isinstance(child, Node):
                if child.tag == tag:
                    yield child
                yield from child.descendants(tag)

    def content(self):
        def fragments(node):
            if node.tag == "br":
                yield "\n"
            for child in node.children:
                if isinstance(child, str):
                    yield child
                elif child.tag not in {"script", "style"}:
                    yield from fragments(child)
            if node.tag in BLOCK and node.tag != "br":
                yield "\n"
        return "\n".join(line for part in "".join(fragments(self)).splitlines()
                         if (line := re.sub(r"\s+", " ", part).strip()))

    def links(self, url):
        links = [urljoin(url, a.attrs["href"]) for a in self.descendants("a") if a.attrs.get("href")]
        for span in self.descendants("span"):
            if span.attrs.get("data-extension-key") == "lref-gdrive-file":
                try:
                    params = json.loads(span.attrs.get("data-parameters", "{}"))
                    link = params["macroParams"]["url"]["value"]
                    if isinstance(link, str) and link.startswith("https://"):
                        links.append(link)
                except (ValueError, KeyError, TypeError):
                    continue
        return "\n".join(dict.fromkeys(links))


class Fragment(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.root = Node("document")
        self.stack = [self.root]

    def handle_starttag(self, tag, attrs):
        node = Node(tag, attrs)
        self.stack[-1].children.append(node)
        if tag not in VOID:
            self.stack.append(node)

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag not in VOID:
            self.stack.pop()

    def handle_endtag(self, tag):
        for index in range(len(self.stack) - 1, 0, -1):
            if self.stack[index].tag == tag:
                del self.stack[index:]
                return

    def handle_data(self, data):
        self.stack[-1].children.append(data)


def make_row(*, service="", provisioning="", support="", method="", contact="", notes="", links="",
             source="", version="", kind="Service", aliases="", request_type="", requires="", extra=""):
    return [service, provisioning, support, method, contact, notes, links, source, version, kind,
            aliases, request_type, requires, extra]


def source_rows(html, source="", version=""):
    """Preserve the original service matrix, prose headings and secondary tables."""
    parser = Fragment()
    parser.feed(html)
    rows = []

    def add_note(node, heading="", kind="Note"):
        value, links = node.content(), node.links(source)
        if value or links:
            rows.append(make_row(service=heading, notes=value, links=links, source=source,
                                 version=str(version), kind=kind))

    def table(node):
        matrix = [[child for child in tr.children if isinstance(child, Node) and child.tag in {"th", "td"}]
                  for tr in node.descendants("tr")]
        header = [cell.content() for cell in matrix[0]] if matrix else []
        service_matrix = bool(header and header[0].casefold() == "service")
        if service_matrix:
            rows.append(make_row(service="Service assignment matrix", notes="Original columns: " + " | ".join(header),
                                 source=source, version=str(version), kind="Heading"))
        for cells in matrix[1 if service_matrix else 0:]:
            values = [cell.content() for cell in cells]
            linked = "\n".join(dict.fromkeys(link for cell in cells for link in cell.links(source).splitlines() if link))
            if not any(values) and not linked:
                continue
            if service_matrix:
                values += [""] * 6
                rows.append(make_row(service=values[0], provisioning=values[1], support=values[2],
                                     method=values[3], contact=values[4], notes=values[5], links=linked,
                                     source=source, version=str(version), extra="\n".join(filter(None, values[6:]))))
            else:
                rows.append(make_row(service=values[0], notes=" | ".join(values[1:]), links=linked,
                                     source=source, version=str(version), kind="Reference"))

    def visit(node):
        for child in node.children:
            if not isinstance(child, Node):
                continue
            if child.tag == "table":
                table(child)
            elif child.tag in {"h1", "h2", "h3", "h4", "h5", "h6", "summary"}:
                rows.append(make_row(service=child.content(), links=child.links(source), source=source,
                                     version=str(version), kind="Heading"))
            elif child.tag in {"p", "li"} or child.attrs.get("data-type") == "inline-extension":
                add_note(child)
            elif child.tag not in {"script", "style"}:
                visit(child)
    visit(parser.root)
    return rows


def parse_import(text, *, source=""):
    """Import guide HTML or rows copied with the routing sheet's header."""
    if not isinstance(text, str) or not text.strip():
        raise ValueError("Paste guide HTML or CSV/TSV copied from the routing Sheet, with its header row.")
    if len(text) > 1_500_000:
        raise ValueError("Import at most 1.5 million characters at a time.")
    flattened = text.lstrip("\ufeff \r\n\t")
    if re.match(r"<(?:!doctype|html|div|table|p|h[1-6])\b", flattened, re.I):
        rows = source_rows(flattened, source=source)
        if not rows:
            raise ValueError("The pasted HTML has no readable guide rows.")
        return rows
    separator = "\t" if "\t" in flattened.partition("\n")[0] else ","
    rows = list(csv.reader(io.StringIO(flattened), delimiter=separator))
    if not rows or tuple(value.strip() for value in rows[0]) != HEADERS:
        raise ValueError("Include the exact header row from the Ticket Assignment Guide tab.")
    if any(len(row) > len(HEADERS) for row in rows[1:]):
        raise ValueError("Some rows are wider than the Ticket Assignment Guide header.")
    result = [row + [""] * (len(HEADERS) - len(row)) for row in rows[1:] if any(row)]
    if not result:
        raise ValueError("Include at least one guide row after the header.")
    return result
