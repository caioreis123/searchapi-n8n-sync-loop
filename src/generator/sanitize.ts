const SMALL_WORDS_PATTERN =
  /\b(?:an?d?|a[st]|because|but|by|en|for|i[fn]|neither|nor|o[fnr]|only|over|per|so|some|tha[tn]|the|to|up|upon|vs?\.?|versus|via|when|with|without|yet)\b/i;
const TITLE_TOKENS_PATTERN = /[^\s:–—-]+|./g;
const WHITESPACE_CHAR_PATTERN = /\s/;
const MANUAL_CASE_PATTERN = /.(?=[A-Z]|\..)/;
const ALPHANUMERIC_PATTERN = /[A-Za-z0-9\u00C0-\u00FF]/;

const VERSION_PATTERN = /^v\d+\.\d+$/;
const ALLOWED_IMAGE_EXTENSIONS = new Set(['bmp', 'tiff', 'gif', 'jpg', 'jpeg', 'png', 'webp']);
const ALLOWED_URL_TLDS = new Set(['com', 'org', 'net', 'io', 'edu']);
const DOMAIN_VALUE_PATTERN = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;

const EMOJI_AND_VARIATION_PATTERN = /(\p{Extended_Pictographic}|\p{Regional_Indicator}|\uFE0F)/gu;
const HTML_LINE_BREAK_PATTERN = /<\/?\s*br\s*\/?>/gi;
const VALID_HTML_ELEMENT_PATTERN =
  /^<\/?(?:h\d|p|b|em|i|ol|ul|li|code)>$|^<a\s+href=["'][^"']*["']>$|^<\/a>$/i;
const ANGLE_PAIR_PATTERN = /<([^<>]*)>/g;
const ANCHOR_MISSING_PROTOCOL_PATTERN =
  /<a\s+href=(['"])(?:http:\/\/)?(?!https:\/\/)([^'"]*)\1/gi;

const ANGLE_PLACEHOLDER_PATTERN = /<[^<>\n@]+?>/;
const MUSTACHE_PLACEHOLDER_PATTERN = /\{\{[^{}\n]+?\}\}/;
const TODO_PLACEHOLDER_PATTERN = /\bTODO\b/i;

const SENSITIVE_PARAM_SUBSTRINGS = ['secret', 'password', 'token', 'apikey'];
const SENSITIVE_PARAM_FALSE_POSITIVES = new Set(['maxTokens', 'password_needs_reset']);

const WEAK_DESCRIPTIONS = [
  'Resource to consume',
  'Resource to operate on',
  'Operation to perform',
  'Action to perform',
  'Method of authentication',
];

const LIMIT_PARAM_NAME = 'limit';
const LIMIT_PARAM_DESCRIPTION = 'Max number of results to return';
const SIMPLIFY_PARAM_NAME = 'simple';
const SIMPLIFY_PARAM_DESCRIPTION =
  'Whether to return a simplified version of the response instead of the raw data';
const RETURN_ALL_PARAM_NAME = 'returnAll';
const RETURN_ALL_PARAM_DESCRIPTION =
  'Whether to return all results or only up to a given limit';
const IGNORE_SSL_PARAM_NAME = 'allowUnauthorizedCerts';
const IGNORE_SSL_PARAM_DESCRIPTION =
  'Whether to connect even if SSL certificate validation is not possible';
const EMAIL_PARAM_NAME = 'email';
const EMAIL_DEFAULT_PLACEHOLDER = 'name@email.com';

const TOP_LEVEL_BUCKET = 'top_level';
const FALLBACK_UPDATE_BUCKET = 'additional_filters';

function isKebabCase(value: string): boolean {
  if (value !== value.toLowerCase()) {
    return false;
  }
  if (/\s/.test(value)) {
    return false;
  }
  if (!/-/.test(value)) {
    return false;
  }
  return value === value.toLowerCase().replace(/\s/g, '-');
}

function isUrlLike(value: string): boolean {
  if (ALLOWED_URL_TLDS.has(value.slice(-3))) {
    return true;
  }
  try {
    new URL(value);
    return true;
  } catch {
    return false;
  }
}

function isAllowedLowercase(value: string): boolean {
  if (isUrlLike(value)) {
    return true;
  }
  if (isKebabCase(value)) {
    return true;
  }
  if (VERSION_PATTERN.test(value)) {
    return true;
  }
  return ALLOWED_IMAGE_EXTENSIONS.has(value);
}

function fixMiscasedIds(value: string): string {
  return value.replace(/\bid\b/gi, 'ID').replace(/\bids\b/gi, 'IDs');
}

export function titleCase(input: string): string {
  let result = '';
  const tokensRegex = new RegExp(TITLE_TOKENS_PATTERN.source, 'g');
  let match: RegExpExecArray | null = tokensRegex.exec(input);
  while (match !== null) {
    const token = match[0];
    const index = match.index;
    const charAfterToken = input.charAt(index + token.length);
    const charAfterColon = input.charAt(index + token.length + 1);
    if (
      !MANUAL_CASE_PATTERN.test(token) &&
      (!SMALL_WORDS_PATTERN.test(token) || index === 0 || index + token.length === input.length) &&
      (charAfterToken !== ':' || WHITESPACE_CHAR_PATTERN.test(charAfterColon))
    ) {
      result += token.replace(ALPHANUMERIC_PATTERN, (char) => char.toUpperCase());
    } else {
      result += token;
    }
    match = tokensRegex.exec(input);
  }
  return result;
}

export function sanitizeDisplayName(raw: string): string {
  const trimmed = raw.trim().replace(/\s+/g, ' ');
  if (!trimmed) {
    return '';
  }
  const cased = isAllowedLowercase(trimmed) ? trimmed : titleCase(trimmed);
  return fixMiscasedIds(cased);
}

export function sanitizeOptionName(raw: string): string {
  const withoutEmoji = raw.replace(EMOJI_AND_VARIATION_PATTERN, '');
  if (withoutEmoji.trim() === '*') {
    return '[All]';
  }
  const withoutStars = withoutEmoji.replace(/\*/g, '');
  const collapsed = withoutStars.trim().replace(/\s+/g, ' ');
  if (!collapsed) {
    return '';
  }
  return sanitizeDisplayName(collapsed);
}

export function sanitizeDescription(
  raw: string,
  options: { type: string; name: string; displayName: string },
): string | undefined {
  if (options.type === 'number' && options.name === LIMIT_PARAM_NAME) {
    return LIMIT_PARAM_DESCRIPTION;
  }
  if (options.type === 'boolean' && options.name === SIMPLIFY_PARAM_NAME) {
    return SIMPLIFY_PARAM_DESCRIPTION;
  }
  if (options.type === 'boolean' && options.name === RETURN_ALL_PARAM_NAME) {
    return RETURN_ALL_PARAM_DESCRIPTION;
  }
  if (options.type === 'boolean' && options.name === IGNORE_SSL_PARAM_NAME) {
    return IGNORE_SSL_PARAM_DESCRIPTION;
  }

  let description = raw
    .replace(HTML_LINE_BREAK_PATTERN, ' ')
    .replace(/`/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!description) {
    return undefined;
  }

  description = description.replace(ANCHOR_MISSING_PROTOCOL_PATTERN, '<a href=$1https://$2$1');

  if (!description.includes('PRIVATE KEY')) {
    description = description.replace(ANGLE_PAIR_PATTERN, (fullMatch) => {
      if (VALID_HTML_ELEMENT_PATTERN.test(fullMatch)) {
        return fullMatch;
      }
      return fullMatch.replace(/</g, '&lt;').replace(/>/g, '&gt;');
    });
  }

  description = description
    .replace(/\b([cC])omma\s+[sS]eparated\b/g, '$1omma-separated')
    .replace(/\bid\b/gi, 'ID')
    .replace(/\bids\b/gi, 'IDs')
    .replace(/\bjson\b/gi, 'JSON')
    .replace(/\burl\b/gi, 'URL')
    .replace(/\burls\b/gi, 'URLs');

  description = description.charAt(0).toUpperCase() + description.slice(1);

  if (
    options.type === 'boolean' &&
    options.name !== SIMPLIFY_PARAM_NAME &&
    !description.startsWith('Whether')
  ) {
    const startsWithAcronym = /^[A-Z]{2,}\b/.test(description);
    const lowerFirst = startsWithAcronym
      ? description
      : description.charAt(0).toLowerCase() + description.slice(1);
    const startsWithSubjectOrGerund = /^(?:the|it|this|to|[a-z]+ing)\b/i.test(lowerFirst);
    description = startsWithSubjectOrGerund
      ? `Whether ${lowerFirst}`
      : `Whether to ${lowerFirst}`;
  }

  const egLess = description.replace('e.g.', '');
  const sentenceCount = egLess.split('. ').length;
  if (sentenceCount === 1) {
    if (description.endsWith('.')) {
      description = description.slice(0, -1).trimEnd();
    }
  } else if (
    !description.endsWith('.') &&
    !description.endsWith('!') &&
    !description.endsWith('?') &&
    !description.endsWith('---') &&
    !description.endsWith('</code>')
  ) {
    description = `${description}.`;
  }

  if (!description) {
    return undefined;
  }

  const lowerDescription = description.toLowerCase();
  if (WEAK_DESCRIPTIONS.some((weak) => lowerDescription.includes(weak.toLowerCase()))) {
    return undefined;
  }

  const triviaLess = description.replace(/^The\s+/i, '').replace(/\.$/, '').trim();
  if (triviaLess.toLowerCase() === options.displayName.trim().toLowerCase()) {
    return undefined;
  }

  return description;
}

export function sanitizePlaceholder(
  raw: string | null | undefined,
  options: { type: string; name: string },
): string | undefined {
  const cleanedRaw = typeof raw === 'string' ? raw.trim().replace(/\s+/g, ' ') : '';

  if (options.name === EMAIL_PARAM_NAME && options.type === 'string') {
    if (!cleanedRaw) {
      return EMAIL_DEFAULT_PLACEHOLDER;
    }
  }

  if (!cleanedRaw) {
    return undefined;
  }

  if (
    ANGLE_PLACEHOLDER_PATTERN.test(cleanedRaw) ||
    MUSTACHE_PLACEHOLDER_PATTERN.test(cleanedRaw) ||
    TODO_PLACEHOLDER_PATTERN.test(cleanedRaw)
  ) {
    return options.name === EMAIL_PARAM_NAME && options.type === 'string'
      ? EMAIL_DEFAULT_PLACEHOLDER
      : undefined;
  }

  if (cleanedRaw.includes('SELECT') || cleanedRaw.includes('id,name')) {
    return cleanedRaw;
  }

  return fixMiscasedIds(cleanedRaw);
}

export function isSensitiveParamName(name: string): boolean {
  if (SENSITIVE_PARAM_FALSE_POSITIVES.has(name)) {
    return false;
  }
  const lowerName = name.toLowerCase();
  return SENSITIVE_PARAM_SUBSTRINGS.some((needle) => lowerName.includes(needle));
}

export function optionComparator(
  firstOption: { name: string },
  secondOption: { name: string },
): number {
  if (VERSION_PATTERN.test(firstOption.name)) {
    if (firstOption.name === secondOption.name) {
      return 0;
    }
    return parseFloat(firstOption.name.slice(1)) > parseFloat(secondOption.name.slice(1)) ? -1 : 1;
  }
  return firstOption.name.localeCompare(secondOption.name);
}

export function optionComparatorForCollection(
  firstOption: { displayName: string },
  secondOption: { displayName: string },
): number {
  if (VERSION_PATTERN.test(firstOption.displayName)) {
    if (firstOption.displayName === secondOption.displayName) {
      return 0;
    }
    return parseFloat(firstOption.displayName.slice(1)) >
      parseFloat(secondOption.displayName.slice(1))
      ? -1
      : 1;
  }
  return firstOption.displayName.localeCompare(secondOption.displayName);
}

export function formatSingleQuoted(value: string): string {
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t');
  return `'${escaped}'`;
}

export function autoLabelEnumValue(rawValue: string): string {
  const trimmed = rawValue.trim();
  if (trimmed === '') {
    return 'Any';
  }
  if (trimmed === '*') {
    return '[All]';
  }
  if (DOMAIN_VALUE_PATTERN.test(trimmed)) {
    return fixMiscasedIds(trimmed);
  }
  const spaced = trimmed.replace(/[_-]+/g, ' ');
  const sanitized = sanitizeOptionName(spaced);
  return sanitized || fixMiscasedIds(trimmed);
}

export function normalizeBucketName(rawBucket: string): string {
  const normalized = rawBucket
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!normalized || normalized === TOP_LEVEL_BUCKET) {
    return TOP_LEVEL_BUCKET;
  }
  if (/update/.test(normalized)) {
    return FALLBACK_UPDATE_BUCKET;
  }
  return normalized;
}
