# medmap: rules fixed before the run

This file was committed before any extraction or matching was run. The git
history shows the date. Anything changed after a run is listed at the bottom
with the reason.

## The question

Before modern medicine, physicians in China, Korea, India and the
Greco-Roman world wrote down what they saw at the bedside. Which illnesses
did they describe in the same way, and how many of those shared
descriptions were inherited from another tradition rather than observed
independently?

We compare **what was observed**: symptoms, signs, course, who falls ill
and when. We make no claim about whether any treatment works, and the
output never recommends one.

## Corpus

Built by `fetch_corpus.py`; sources and licences are listed there. Four
traditions, about 10M tokens. China is about 58% of the corpus, because
China produced far more medical writing. Results are reported per pair of
traditions, never as raw counts that would favour the largest corpus.

## Stage 1: disease cards

Agents read the texts and write one card per illness a text describes:

| field | content |
|---|---|
| `id` | assigned by the script, e.g. `C0412`; the native name is not part of it |
| `tradition`, `file` | where the description is |
| `native_name` | the name in the text, in its own script or transliteration |
| `features` | observed features only, in plain English, one per item: "urine tastes sweet", "fever returns every third day" |
| `course`, `who` | how it develops; who gets it, at what age or season |
| `quote` | the passage the features come from, copied exactly |
| `cites` | any earlier text the passage says it quotes (e.g. 《千金》, 《靈樞》) |

Features must describe what a physician could see, hear, smell, taste or be
told. They must not name a modern disease ("diabetes", "malaria",
"tuberculosis") and must not repeat a translator's gloss. A script removes
cards whose features contain any term from `banned_terms.txt` and logs them.

## Stage 2: matching, done blind

Savant reads every card in one request with `native_name` and `quote`
removed, so it sees only ids, traditions and features. It proposes groups of
cards from at least two traditions that describe the same illness, and for
each group lists the features the cards share.

**Masking matters** because Savant already knows that 消渴 and madhumeha
are usually read as diabetes. With names removed it has to match on what
the texts say.

## What counts as a match

A group counts only if the shared features include at least **three
specific features**. A feature is specific if it appears in fewer than 2% of
all cards ("urine tastes sweet" is specific; "fever" and "weakness" are not).
The script computes the 2% list from the cards before matching.

## Controls

1. **Chance baseline.** The matching is run a second time on decoy cards:
   the same cards with features shuffled among cards of the same tradition.
   The number of groups that pass the rule above on decoys is the chance
   rate. Real results are reported next to it.
2. **Known pairs (recall).** `answer_key.csv` lists illnesses that
   historians of medicine have commonly identified across these traditions.
   After matching, names are restored and we count how many of these the
   blind matching found.
3. **Known absence (false alarms).** The answer key also lists cases where
   a tradition is generally held *not* to describe the illness (smallpox in
   the Hippocratic writings). A group that puts such a tradition in is a
   false alarm.
4. **Quotes.** Every quote must appear in its file character for character
   (whitespace normalised). Cards whose quote fails are dropped and counted.

## Inherited or independent

Each matched pair of traditions gets a label, applied by script:

- **cited**: a card's `cites` names a text from the other tradition, or the
  quote matches a passage in the other tradition's corpus (12+ characters in
  common for Chinese, 8+ words for English).
- **contact possible**: the pair had known contact before the later text was
  written: China with Korea (always), China with India (Buddhist
  transmission, from the 5th century), India with Greece (after Alexander).
- **no known contact**: China or Korea with the Greco-Roman texts. These
  are the closest thing in this corpus to independent observation.

## Human check

Brian reads Chinese and Korean and checks a random sample of 30 cards from
those traditions against the text, and every group reported as a finding.
The top findings are compared with published history of medicine; we say
which are already known and which we could not find described anywhere.

## What we will not claim

- That any traditional treatment works.
- That two traditions "discovered the same disease" when the only shared
  features are common ones.
- That matches labelled "contact possible" were independent.
- A total count of diseases in any tradition; the agents do not read every
  line with equal care, and we report coverage instead.

## Changes after the first run

- **Dec 14, during extraction, before any matching:** `answer_key.csv` gained
  simplified-character and alternate spellings of the same names (黄疸 next to
  黃疸, madhu-meha next to madhumeha). The Chinese corpus is in simplified
  characters, so the traditional forms alone could never match. No illness was
  added or removed.
- **Clarification of "specific":** a shared feature counts as appearing on a
  card when that card has a feature containing all of its content words
  (English words of three or more letters, common function words removed).
- **Extraction settings found in the pilot:** parts of at most 30,000
  characters, Savant's low reasoning effort for extraction (full effort for
  matching), and an instruction to card every illness that has its own
  heading. These were fixed before the full extraction began.
- **Matching in anchored batches (fixed after a test on 849 cards, before the
  full matching):** one request with every card returned only about 15
  groups, because most of the output budget went on reasoning. So every
  matching request still carries every card, and asks for partners of 80
  "anchor" cards from Greece, Korea and India (Greece first). China is
  covered as the partner side. Low reasoning effort; medium used the whole
  budget on reasoning and returned nothing.
- **Card ids** are random six-letter codes with no tradition letter: in the
  test, ids like C00279 / K00279 led the matcher to invent partners by
  swapping the letter. The evidence check caught every such case.
- **Each card must support three specific features** (as written above); the
  first scoring code wrongly required every card to support every feature.
- **"A or B" features** count as present on a card that has A or has B, so a
  list of alternatives cannot make a common observation look rare.
- **Chance baseline on a 25% sample:** decoy matching is run on every 4th
  anchor batch, and compared with the real matching on the same anchors.
- **After the full matching:** the scorer now skips malformed groups (a
  `shared` entry that is a list instead of an object) instead of crashing.
  No group that was well formed is scored differently.
