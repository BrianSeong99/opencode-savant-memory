"""Build the medmap corpus: classical medical texts from four traditions.

Every text is public domain (ancient originals, or English translations
published 1849-1916). Sources:
  China  - github.com/xiaopangxia/TCM-Ancient-Books (plain-text classics)
  Korea  - ko.wikisource.org, Donguibogam (1613), classical Chinese original
  India  - GRETIL (Sanskrit originals) and archive.org (English translations:
           Charaka, Kaviratna 1890-1908; Sushruta, Bhishagratna 1907-1916)
  Greece/Rome - archive.org / Project Gutenberg (Hippocrates, Adams 1849;
           Aretaeus, Adams 1856; Celsus, Grieve 1838)

Usage: python3 fetch_corpus.py [raw_dir] [out_dir]
Downloads anything missing into raw_dir, then writes UTF-8 parts of at
most PART_CHARS characters into out_dir/<tradition>/ and a MANIFEST.csv.
"""
import csv, glob, html, os, re, subprocess, sys, time, urllib.parse, urllib.request

RAW = sys.argv[1] if len(sys.argv) > 1 else "./raw"
OUT = sys.argv[2] if len(sys.argv) > 2 else "./corpus"
PART_CHARS = 60_000
UA = {"User-Agent": "medmap-corpus/1.0"}

CHINA = {  # file number in TCM-Ancient-Books -> short name
    "437": "suwen", "431": "lingshu", "457": "shanghanlun", "499": "jinkui",
    "571": "zhubingyuanhoulun", "532": "qianjinyaofang", "051": "qianjinyifang",
    "053": "waitaimiyao", "075": "zhouhoufang", "504": "maijing",
    "301": "zhenjiujiayijing", "055": "taipingshenghuifang", "060": "shengjizonglu",
}
INDIA = {
    "sa_carakasamhita_parts": "https://gretil.sub.uni-goettingen.de/gretil/corpustei/transformations/plaintext/sa_agniveza-carakasaMhitA-parts-comm.txt",
    "sa_astangahrdaya": "https://gretil.sub.uni-goettingen.de/gretil/corpustei/transformations/plaintext/sa_vAgbhaTa-aSTAGgahRdayasUtra.txt",
    "sa_bhavaprakasa": "https://gretil.sub.uni-goettingen.de/gretil/corpustei/transformations/plaintext/sa_bhAvamizra-bhAvaprakAza.txt",
    "en_charaka": "https://archive.org/download/BIUSante_47357/BIUSante_47357_djvu.txt",
    "en_sushruta": "https://archive.org/download/englishtranslati00susruoft/englishtranslati00susruoft_djvu.txt",
}
GREECE = {
    "en_hippocrates_v1": "https://www.gutenberg.org/cache/epub/72583/pg72583.txt",
    "en_hippocrates_v2": "https://archive.org/download/genuineworksofhi02hippuoft/genuineworksofhi02hippuoft_djvu.txt",
    "en_aretaeus": "https://archive.org/download/extantworksofare00aret/extantworksofare00aret_djvu.txt",
    "en_celsus": "https://archive.org/download/b21515451/b21515451_djvu.txt",
}
KOREA_PAGES = ["동의보감/내경편", "동의보감/외형편", "동의보감/잡병편", "동의보감/침구편"]


def fetch(url, path):
    if os.path.exists(path) and os.path.getsize(path) > 1000:
        return
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=300) as r:
        open(path, "wb").write(r.read())
    time.sleep(1)


def decode(path):
    raw = open(path, "rb").read()
    for enc in ("utf-8", "gb18030"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            pass
    return raw.decode("utf-8", "ignore")


def wikisource_text(page):
    url = "https://ko.wikisource.org/wiki/" + urllib.parse.quote(page)
    h = urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60).read().decode("utf-8")
    b = h.split('id="mw-content-text"')[1].split('id="catlinks"')[0]
    b = re.sub(r"<(script|style)[^>]*>.*?</\1>", "", b, flags=re.S)
    t = re.sub(r"<br ?/?>|</p>|</div>|</h\d>|</li>", "\n", b)
    t = html.unescape(re.sub(r"<[^>]+>", "", t))
    return re.sub(r"\n{3,}", "\n\n", t)


def clean(t):
    t = t.replace("\r", "")
    t = re.sub(r"[ \t]+\n", "\n", t)
    return re.sub(r"\n{3,}", "\n\n", t).strip() + "\n"


def write_parts(tradition, name, text, rows, source):
    d = os.path.join(OUT, tradition)
    os.makedirs(d, exist_ok=True)
    paras, part, n = text.split("\n"), [], 1
    size = 0
    def flush():
        nonlocal part, size, n
        if not part:
            return
        body = "\n".join(part)
        fn = f"{name}.{n:03d}.txt"
        open(os.path.join(d, fn), "w").write(body + "\n")
        rows.append([tradition, name, f"{tradition}/{fn}", len(body), source])
        part, size, n = [], 0, n + 1
    for p in paras:
        while len(p) > PART_CHARS:  # very long lines (some Chinese files have no breaks)
            cut = PART_CHARS - size
            part.append(p[:cut]); size += cut; flush(); p = p[cut:]
        if size + len(p) + 1 > PART_CHARS:
            flush()
        part.append(p); size += len(p) + 1
    flush()


def main():
    rows = []
    tcm = os.path.join(RAW, "tcm")
    if not os.path.isdir(tcm):
        subprocess.run(["git", "clone", "--depth", "1", "-q", "https://github.com/xiaopangxia/TCM-Ancient-Books.git", tcm], check=True)
    for num, name in CHINA.items():
        f = glob.glob(os.path.join(tcm, f"{num}-*.txt"))[0]
        write_parts("china", name, clean(decode(f)), rows, "TCM-Ancient-Books/" + os.path.basename(f))
    for name, url in INDIA.items():
        p = os.path.join(RAW, "ind", name + ".txt"); fetch(url, p)
        write_parts("india", name, clean(decode(p)), rows, url)
    for name, url in GREECE.items():
        p = os.path.join(RAW, "grc", name + ".txt"); fetch(url, p)
        write_parts("greece", name, clean(decode(p)), rows, url)
    for page in KOREA_PAGES:
        p = os.path.join(RAW, "kor", page.replace("/", "_") + ".txt")
        if not os.path.exists(p):
            os.makedirs(os.path.dirname(p), exist_ok=True)
            open(p, "w").write(wikisource_text(page)); time.sleep(2)
        name = "donguibogam_" + {"내경편": "naegyeong", "외형편": "oehyeong", "잡병편": "japbyeong", "침구편": "chimgu"}[page.split("/")[1]]
        write_parts("korea", name, clean(open(p).read()), rows, "https://ko.wikisource.org/wiki/" + page)
    with open(os.path.join(OUT, "MANIFEST.csv"), "w", newline="") as f:
        w = csv.writer(f); w.writerow(["tradition", "work", "file", "chars", "source"]); w.writerows(rows)
    print(f"{len(rows)} parts written to {OUT}")


if __name__ == "__main__":
    main()
