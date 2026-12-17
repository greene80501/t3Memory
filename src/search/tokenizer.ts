import fs from 'node:fs';

export interface EncodedBatch {
  batchSize: number;
  seqLen: number;
  inputIds: BigInt64Array;
  attentionMask: BigInt64Array;
  tokenTypeIds: BigInt64Array;
}

/**
 * Minimal, zero-dependency BERT WordPiece tokenizer reading standard HuggingFace `tokenizer.json`.
 * Supports both single-sequence bi-encoder inputs (`bge-small-en-v1.5`) and padded sequence pairs
 * (`ms-marco-MiniLM-L-6-v2` cross-encoder).
 */
export class WordPieceTokenizer {
  private readonly vocab: Map<string, number>;
  private readonly lowercase: boolean;
  private readonly stripAccents: boolean;
  private readonly prefix: string;
  private readonly unkId: number;
  private readonly clsId: number;
  private readonly sepId: number;
  private readonly padId: number;
  private readonly maxWordChars: number;

  constructor(json: Record<string, unknown>) {
    const model = (json.model ?? {}) as Record<string, unknown>;
    const rawVocab = (model.vocab ?? {}) as Record<string, number>;
    this.vocab = new Map<string, number>();
    for (const [tok, id] of Object.entries(rawVocab)) {
      this.vocab.set(tok, Number(id));
    }

    const normalizer = (json.normalizer ?? {}) as Record<string, unknown>;
    this.lowercase = normalizer.lowercase !== false;
    this.stripAccents = normalizer.strip_accents === true || (normalizer.strip_accents == null && this.lowercase);
    this.prefix = typeof model.continuing_subword_prefix === 'string' ? model.continuing_subword_prefix : '##';
    this.maxWordChars = typeof model.max_input_chars_per_word === 'number' ? model.max_input_chars_per_word : 100;

    const unkTok = typeof model.unk_token === 'string' ? model.unk_token : '[UNK]';
    this.unkId = this.vocab.get(unkTok) ?? 100;
    this.clsId = this.vocab.get('[CLS]') ?? 101;
    this.sepId = this.vocab.get('[SEP]') ?? 102;
    this.padId = this.vocab.get('[PAD]') ?? 0;
  }

  public static fromFile(tokenizerJsonPath: string): WordPieceTokenizer {
    const parsed = JSON.parse(fs.readFileSync(tokenizerJsonPath, 'utf8')) as Record<string, unknown>;
    return new WordPieceTokenizer(parsed);
  }

  /** Split text into WordPiece token IDs (without [CLS]/[SEP]). */
  public tokenizeToIds(text: string): number[] {
    const basicTokens = this.basicTokenize(text);
    const ids: number[] = [];
    for (const word of basicTokens) {
      if (word.length > this.maxWordChars) {
        ids.push(this.unkId);
        continue;
      }
      let start = 0;
      const subIds: number[] = [];
      let bad = false;
      while (start < word.length) {
        let end = word.length;
        let foundId: number | undefined;
        while (start < end) {
          const piece = start > 0 ? this.prefix + word.slice(start, end) : word.slice(start, end);
          const id = this.vocab.get(piece);
          if (id !== undefined) {
            foundId = id;
            break;
          }
          end--;
        }
        if (foundId === undefined) {
          bad = true;
          break;
        }
        subIds.push(foundId);
        start = end;
      }
      if (bad) ids.push(this.unkId);
      else for (const id of subIds) ids.push(id);
    }
    return ids;
  }

  public encodeSingle(text: string, maxLength = 512): EncodedBatch {
    const raw = this.tokenizeToIds(text).slice(0, Math.max(1, maxLength - 2));
    const seq = [this.clsId, ...raw, this.sepId];
    const seqLen = seq.length;
    const inputIds = new BigInt64Array(seqLen);
    const attentionMask = new BigInt64Array(seqLen);
    const tokenTypeIds = new BigInt64Array(seqLen);
    for (let i = 0; i < seqLen; i++) {
      inputIds[i] = BigInt(seq[i]);
      attentionMask[i] = 1n;
      tokenTypeIds[i] = 0n;
    }
    return { batchSize: 1, seqLen, inputIds, attentionMask, tokenTypeIds };
  }

  public encodePairs(pairs: Array<[string, string]>, maxLength = 512): EncodedBatch {
    const encoded: Array<{ ids: number[]; types: number[] }> = [];
    let maxSeq = 0;
    const budget = Math.max(4, maxLength - 3);

    for (const [a, b] of pairs) {
      const aIds = this.tokenizeToIds(a);
      const bIds = this.tokenizeToIds(b);
      // Truncate longest sequence first to stay within maxLength
      while (aIds.length + bIds.length > budget) {
        if (aIds.length > bIds.length) aIds.pop();
        else bIds.pop();
      }
      const ids = [this.clsId, ...aIds, this.sepId, ...bIds, this.sepId];
      const types = new Array<number>(ids.length).fill(0);
      for (let i = aIds.length + 2; i < ids.length; i++) types[i] = 1;
      if (ids.length > maxSeq) maxSeq = ids.length;
      encoded.push({ ids, types });
    }

    const batchSize = encoded.length;
    const seqLen = Math.max(1, maxSeq);
    const inputIds = new BigInt64Array(batchSize * seqLen);
    const attentionMask = new BigInt64Array(batchSize * seqLen);
    const tokenTypeIds = new BigInt64Array(batchSize * seqLen);
    const padBig = BigInt(this.padId);

    for (let row = 0; row < batchSize; row++) {
      const { ids, types } = encoded[row];
      const base = row * seqLen;
      for (let col = 0; col < seqLen; col++) {
        if (col < ids.length) {
          inputIds[base + col] = BigInt(ids[col]);
          attentionMask[base + col] = 1n;
          tokenTypeIds[base + col] = BigInt(types[col]);
        } else {
          inputIds[base + col] = padBig;
          attentionMask[base + col] = 0n;
          tokenTypeIds[base + col] = 0n;
        }
      }
    }

    return { batchSize, seqLen, inputIds, attentionMask, tokenTypeIds };
  }

  private basicTokenize(raw: string): string[] {
    // Clean control chars & normalize whitespace
    let text = raw.replace(/[\u0000\uFFFD]/g, '').replace(/[\t\r\n]/g, ' ');
    if (this.lowercase) text = text.toLowerCase();
    if (this.stripAccents) {
      text = text.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    }

    const out: string[] = [];
    let cur = '';
    for (let i = 0; i < text.length; i++) {
      const cp = text.codePointAt(i)!;
      const ch = cp > 0xffff ? (i++, String.fromCodePoint(cp)) : text[i];
      if (ch === ' ' || /\s/.test(ch)) {
        if (cur) {
          out.push(cur);
          cur = '';
        }
      } else if (isPunctuation(cp) || isCjk(cp)) {
        if (cur) {
          out.push(cur);
          cur = '';
        }
        out.push(ch);
      } else {
        cur += ch;
      }
    }
    if (cur) out.push(cur);
    return out;
  }
}

function isPunctuation(cp: number): boolean {
  if (
    (cp >= 33 && cp <= 47) ||
    (cp >= 58 && cp <= 64) ||
    (cp >= 91 && cp <= 96) ||
    (cp >= 123 && cp <= 126)
  ) {
    return true;
  }
  return /\p{P}/u.test(String.fromCodePoint(cp));
}

function isCjk(cp: number): boolean {
  return (
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x20000 && cp <= 0x2a6df) ||
    (cp >= 0xf900 && cp <= 0xfaff)
  );
}
