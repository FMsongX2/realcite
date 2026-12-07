# RealCite — turn ghost citations into real ones

**Live demo:** https://fmsongx2.github.io/realcite/ · **Video (1:27):** https://youtu.be/dTC7XcZfVzo · **Evaluation:** [EVALUATION.md](EVALUATION.md) · Built for [AI OpenBuild 2026](https://ai-openbuild.devpost.com/)

Chatbots invent references, and even real references are often cited for claims the paper never makes. RealCite takes a paragraph and its reference list and answers three questions for every citation:

1. **Does the paper exist, and are the details right?** Each reference is matched against Crossref, OpenAlex and Semantic Scholar: title, authors, year, DOI and venue.
2. **Does the cited paper support the sentence?** A natural-language-inference (NLI) model compares the citing sentence with each sentence of the paper's abstract, and an embedding model flags citations that are about a different topic.
3. **If not, what real paper does?** For every unsupported or fabricated citation, RealCite searches OpenAlex with the sentence, ranks the results by meaning, and keeps only papers whose abstract the NLI model says entails the sentence, with the evidence sentence shown.

Everything AI runs **in your browser** (transformers.js, WebAssembly). No account, no API key, and your text is never uploaded; only titles, DOIs and citing sentences are sent as search queries to the public indexes.

## Who it is for

Students who draft with ChatGPT-style assistants, and teaching assistants who grade their reference lists. Studies of chatbot-generated bibliographies report fabricated references at rates from 18% (GPT-4) to 55% (GPT-3.5) in 2023 ([Walters & Wilder, Scientific Reports](https://www.nature.com/articles/s41598-023-41032-5)) and 19.9% for GPT-4o in 2025 ([Linardon et al., JMIR Mental Health](https://mental.jmir.org/2025/1/e80371)).

## How it works

```mermaid
flowchart LR
  IN[Text + reference list] --> P[Parse references and in-text citations]
  P --> L[Look up: DOI, Crossref, Semantic Scholar]
  L --> V[Existence verdict: verified / wrong details / not in index / likely fabricated]
  V --> A[Abstract from OpenAlex]
  P --> S[Citing sentences]
  S & A --> N[NLI over abstract sentences + embedding relevance]
  N -->|not supported| F[Repair: OpenAlex search -> MiniLM ranking -> NLI verification]
  N & F --> UI[Cards with evidence and a corrected reference list]
```

| Stage | Method | Why |
|---|---|---|
| Parsing | Own heuristics for APA, MLA, Chicago, IEEE, Vancouver and BibTeX; author-year and numeric in-text citations | Students paste mixed formats; existing parsers target one format |
| Existence | Best title match across indexes, then author-by-author, year, DOI and venue comparison (venue aliases such as NeurIPS = NIPS = Neural Information Processing Systems, abbreviation-aware journal names) | Fabricated references are usually plausible mixtures of real fields, not random titles |
| Support | `DeBERTa-v3-base-mnli-fever-anli` (int8 ONNX) scores every abstract sentence and sentence pair against the claim; supported if max entailment ≥ 0.7 | Chosen on SciFact over the xsmall and small NLI models (see below) |
| Wrong-paper check | `all-MiniLM-L6-v2` cosine between the claim and the abstract; below 0.3 the citation is flagged as off-topic | Swapped citations are topically unrelated; NLI alone calls them "not addressed" |
| Repair | OpenAlex relevance search with the sentence's keywords, MiniLM re-ranking of 20 results, NLI verification of the top 6 | A suggestion is shown as verified only if the NLI model finds entailing evidence in its abstract |

### Model choice

The NLI model was chosen before building the UI by running three browser-ready models on the same 640 SciFact claim–abstract pairs (Node, same transformers.js runtime, best single abstract sentence, entailment threshold 0.7; reproduce with `node eval/model-compare.ts`):

| Model (int8 ONNX) | Download | Supporting abstracts found | Precision of "supported" | Unrelated (swapped) abstracts labelled "contradiction" |
|---|---|---|---|---|
| nli-deberta-v3-xsmall | 87 MB | 32% (44/138) | 88% | 46% (139/300) |
| nli-deberta-v3-small | 142 MB | 37% (51/138) | 85% | 50% (150/300) |
| **DeBERTa-v3-base-mnli-fever-anli** | 244 MB | **44% (61/138)** | **88%** | **16% (47/300)** |

The base model trained on MNLI, FEVER and ANLI finds more support at the same precision and produces three times fewer spurious contradictions. The app then adds sentence-pair windows and an embedding relevance check; the final numbers from the app's own code are in [EVALUATION.md](EVALUATION.md) (86% precision, 50–59% recall, no swapped abstract accepted as support).

## How it compares

| | Install / key needed | Existence check | Detail errors (authors, venue, DOI) | Does the paper support the sentence? | Suggests a real replacement |
|---|---|---|---|---|---|
| CheckIfExist | Web app | Yes | Partly | No | No |
| RefChecker | LLM API key for deep checks | Yes | Yes | No | No |
| Hallucinator | Python, PDF input | Yes | Partly | No | No |
| HalluCiteChecker | Local databases | Yes (ACL/arXiv/DBLP only) | Partly | No | No |
| verirefs | Python + local DBLP index; claims need Claude | Yes | Yes | Yes (LLM) | No |
| **RealCite** | **Nothing: open a web page** | Yes | Yes | **Yes (local NLI)** | **Yes, NLI-verified** |

Tool capabilities are summarized from their documentation and from [Badalova & Mayr 2026](https://arxiv.org/html/2607.22693); RealCite was not benchmarked against them on the same inputs except where EVALUATION.md says so.

## Run it locally

```bash
npm install
npm run dev                    # the app
npm run eval:hallmark-dev      # existence check, development sample (rules tuned here)
npm run eval:hallmark-test-b   # existence check, test sample B (current rules)
npm run eval:parse             # parser accuracy per citation style (offline)
npm test                       # parser unit tests
npm run eval:scifact           # support check, SciFact dev + held-out train claims
npm run eval:repair            # repair step (uses ~10 OpenAlex credits per claim)
npm run eval:report            # regenerate the tables in EVALUATION.md
```

`eval/results/hallmark-test_public-v1.json` (v1 rules, test sample A) and `hallmark-test_public-unseen-v2.json` (v2 rules, test sample B while it was still unseen) are kept as recorded.

Node 22.18+ runs the TypeScript evaluation scripts directly (type stripping).

## Limitations

- Support is judged from the **abstract only**. A claim backed by a paper's results section but not its abstract shows as "does not clearly back"; that is a prompt to read the paper, not a verdict that the citation is wrong.
- English only. Books, reports, web pages and many non-English works are missing from the indexes and are reported as "not in the indexes", never as fabricated.
- Keyless OpenAlex search allows about 100 searches per IP per day; the repair step uses one per sentence. You can paste your own free OpenAlex key in settings (stored only in your browser).
- The first run downloads about 270 MB of models; later runs use the browser cache.

## Credits

Pre-existing components used under their licenses:

- [transformers.js](https://github.com/huggingface/transformers.js) (Apache-2.0) and ONNX Runtime Web
- [Xenova/DeBERTa-v3-base-mnli-fever-anli](https://huggingface.co/Xenova/DeBERTa-v3-base-mnli-fever-anli), ONNX export of [MoritzLaurer/DeBERTa-v3-base-mnli-fever-anli](https://huggingface.co/MoritzLaurer/DeBERTa-v3-base-mnli-fever-anli) (MIT)
- [Xenova/all-MiniLM-L6-v2](https://huggingface.co/Xenova/all-MiniLM-L6-v2) (Apache-2.0)
- Metadata from [Crossref](https://www.crossref.org/), [OpenAlex](https://openalex.org/) (CC0) and [Semantic Scholar](https://www.semanticscholar.org/product/api)
- Evaluation data: [HALLMARK](https://github.com/rpatrik96/hallmark) (MIT, files in `eval/data/` with its license), [SciFact](https://github.com/allenai/scifact) (downloaded by the script, not redistributed)
- [Vite](https://vitejs.dev/) (MIT)

Built during the event (December 2026): the reference parser, the lookup and verdict logic, venue and author matching, the support and repair pipeline, the Web Worker integration, the interface, the example, and all evaluation scripts and results.

**AI assistance:** the code and documentation were written with the help of an AI coding assistant (Claude). All evaluation numbers come from running the scripts in `eval/`.

## License

MIT
