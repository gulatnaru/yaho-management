import { ServiceDenied } from "./contracts";
import { hasKoreanNumeral, parsePublicNumericAtom } from "./public-numerals";
export type PublicTextKind = "FREE" | "LOCATION";
// Unapproved administrator prose cannot be proven safe by an open-ended
// natural-language parser. Only these individually reviewed, count-neutral
// words are accepted; addresses and other legitimate text may be rejected.
const SAFE_WORDS = new Set(["야호", "숲", "숲체험", "숲에서", "배우는", "자연", "체험", "자연체험", "탐험숲", "자연미술", "곤충관찰", "별관찰", "미술마당", "생태숲", "공원", "입구", "산책", "산책로", "놀이", "활동", "안내", "준비", "장소", "합성", "설명", "프로그램", "다른", "테스트"]);
export function safePublicText(value: string, max = 1000, kind: PublicTextKind = "FREE") {
    void kind;
    const normalized = value.normalize("NFKC").replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "").normalize("NFKC");
    if (!normalized.trim() || normalized.length > max ||
        /[<>]|https?:|[\w.+-]+@[\w.-]+\.[a-z]{2,}|(?:\+?82[- ]?)?0\d{1,2}[- ]?\d{3,4}[- ]?\d{4}/i.test(normalized) ||
        /ignore.*instructions|system\s*prompt|이전\s*지시.*무시|개인정보.*조회|SQL/i.test(normalized))
        throw new ServiceDenied();
    return normalized;
}
export function safePublicFreeText(value: string, max = 1000, kind: PublicTextKind = "FREE") {
    const normalized = safePublicText(value, max, kind);
    if (/\p{N}/u.test(normalized) || hasKoreanNumeral(normalized, normalized.replace(/\s+/gu, ""), true) ||
        !/^[가-힣\s]+$/u.test(normalized) || normalized.trim().split(/\s+/u).some(word => !SAFE_WORDS.has(word))) throw new ServiceDenied();
    return normalized;
}

/** Lexical validation only; the caller must separately establish publication authority. */
export function safePublicNumericAtom(value: string, max = 1000) {
    if (value.length > max || !parsePublicNumericAtom(value)) throw new ServiceDenied();
    safePublicText(value, max);
    return parsePublicNumericAtom(value)!;
}
