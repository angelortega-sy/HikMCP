import pymupdf, re, sys
src, out, first, last = sys.argv[1], sys.argv[2], int(sys.argv[3]), int(sys.argv[4])
doc = pymupdf.open(src)
with open(out, 'w', encoding='utf-8') as f:
    for i in range(first - 1, min(last, doc.page_count)):
        f.write(f"\n===== PDF PAGINA {i + 1} =====\n")
        f.write(doc[i].get_text())
print(f"paginas {first}-{min(last, doc.page_count)} de {doc.page_count} -> {out}")
