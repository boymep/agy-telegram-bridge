export type EnvMap = Record<string, string | undefined>;

export interface WritableOutput {
  write(chunk: string): unknown;
}

export interface ResolveEnvPathOptions {
  envFile?: string | undefined;
  cwd?: string | undefined;
}

export interface LoadEnvOptions {
  envFile?: string | undefined;
  cwd?: string | undefined;
  baseEnv?: EnvMap | undefined;
}

export interface SaveChatIdOptions {
  envFile?: string | undefined;
  envPath?: string | undefined;
  cwd?: string | undefined;
  createIfMissing?: boolean | undefined;
}

export type TelegramParseMode = 'HTML' | 'MarkdownV2' | 'Markdown';

export const CHAT_ACTIONS = [
  'typing',
  'upload_photo',
  'record_video',
  'upload_video',
  'record_voice',
  'upload_voice',
  'upload_document',
  'choose_sticker',
  'find_location',
  'record_video_note',
  'upload_video_note',
] as const;

export type ChatAction = (typeof CHAT_ACTIONS)[number];

export interface TypingStateFile {
  pid: number;
  token: string;
  action: ChatAction;
  chatId: string;
  startedAt: number;
  expiresAt: number;
}

export interface StartTypingHeartbeatOptions {
  stateDir: string;
  botToken: string;
  chatId: string | number;
  action?: ChatAction | undefined;
  timeoutSec?: number | undefined;
  intervalMs?: number | undefined;
  apiBase?: string | undefined;
  workerPath?: string | undefined;
}

export interface StartTypingHeartbeatResult {
  pid: number;
  token: string;
  action: ChatAction;
  chatId: string;
  startedAt: number;
  expiresAt: number;
  statePath: string;
}

export interface StopTypingHeartbeatOptions {
  readProcessCommand?: ((pid: number) => string | null) | undefined;
  killProcess?: ((pid: number, signal: NodeJS.Signals) => void) | undefined;
}

export interface StopTypingHeartbeatResult {
  stopped: boolean;
  pid?: number | undefined;
  hadStateFile: boolean;
}

export interface TypingController {
  start(
    options: StartTypingHeartbeatOptions,
  ): StartTypingHeartbeatResult | Promise<StartTypingHeartbeatResult>;
  stop(
    stateDir: string,
    options?: StopTypingHeartbeatOptions,
  ): StopTypingHeartbeatResult | Promise<StopTypingHeartbeatResult>;
}

export interface TelegramInlineKeyboardButton {
  text: string;
  url?: string;
  callback_data?: string;
}

export interface TelegramInlineKeyboardMarkup {
  inline_keyboard: TelegramInlineKeyboardButton[][];
}

export interface TelegramUser {
  id?: number;
  is_bot?: boolean;
  first_name?: string;
  last_name?: string;
  username?: string;
}

export interface TelegramBotUser {
  id: number;
  is_bot: boolean;
  first_name: string;
  username?: string;
}

export interface TelegramChat {
  id: number | string;
  type?: string;
  username?: string;
  first_name?: string;
  last_name?: string;
  title?: string;
}

export interface TelegramPhotoSize {
  file_id: string;
  file_unique_id?: string;
  width?: number;
  height?: number;
  file_size?: number;
}

export interface TelegramVoice {
  file_id: string;
  file_unique_id?: string;
  duration?: number;
  mime_type?: string;
  file_size?: number;
}

export interface TelegramAudio {
  file_id: string;
  file_unique_id?: string;
  duration?: number;
  mime_type?: string;
  file_name?: string;
  file_size?: number;
}

export interface TelegramDocument {
  file_id: string;
  file_unique_id?: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TelegramVideo {
  file_id: string;
  file_unique_id?: string;
  width?: number;
  height?: number;
  duration?: number;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TelegramVideoNote {
  file_id: string;
  file_unique_id?: string;
  length?: number;
  duration?: number;
  file_size?: number;
}

export interface TelegramAnimation {
  file_id: string;
  file_unique_id?: string;
  width?: number;
  height?: number;
  duration?: number;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TelegramTextQuote {
  text?: string;
}

export interface TelegramMessage {
  message_id?: number;
  date?: number;
  chat?: TelegramChat;
  from?: TelegramUser;
  text?: string;
  caption?: string;
  photo?: TelegramPhotoSize[];
  video?: TelegramVideo;
  video_note?: TelegramVideoNote;
  voice?: TelegramVoice;
  audio?: TelegramAudio;
  document?: TelegramDocument;
  animation?: TelegramAnimation;
  reply_to_message?: TelegramMessage;
  quote?: TelegramTextQuote;
}

export interface TelegramCallbackQuery {
  id: string;
  from?: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  channel_post?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export interface TelegramFile {
  file_id: string;
  file_unique_id?: string;
  file_size?: number;
  file_path?: string;
}

export interface TelegramSentMessage extends TelegramMessage {
  message_id: number;
}

export interface TelegramApiError extends Error {
  statusCode?: number;
  telegramCode?: number;
  code?: string;
}

export interface TelegramClientOptions {
  token: string;
  apiBase?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
}

export interface ApiRequestOptions {
  signal?: AbortSignal | undefined;
}

export interface GetUpdatesOptions {
  offset?: number | undefined;
  timeout?: number | undefined;
  allowedUpdates?: string[] | undefined;
  signal?: AbortSignal | undefined;
}

export interface SendMessageOptions {
  chatId: string | number;
  text: string;
  parseMode?: TelegramParseMode | undefined;
  disableWebPagePreview?: boolean | undefined;
  replyMarkup?: TelegramInlineKeyboardMarkup | null | undefined;
  fallbackOnParseError?: boolean | undefined;
}

export interface SendMediaOptions {
  chatId: string | number;
  filePath: string;
  caption?: string | undefined;
  parseMode?: TelegramParseMode | undefined;
  replyMarkup?: TelegramInlineKeyboardMarkup | null | undefined;
  fallbackOnParseError?: boolean | undefined;
}

export interface MediaGroupPhotoItem {
  filePath: string;
  caption?: string | undefined;
  parseMode?: TelegramParseMode | undefined;
}

export type MediaGroupPhotoInput = string | MediaGroupPhotoItem;

export interface SendMediaGroupOptions {
  chatId: string | number;
  photos: MediaGroupPhotoInput[];
  fallbackOnParseError?: boolean | undefined;
}

export interface SendComparisonOptions {
  chatId: string | number;
  leftPath: string;
  rightPath: string;
  caption?: string | undefined;
  parseMode?: TelegramParseMode | undefined;
  replyMarkup?: TelegramInlineKeyboardMarkup | null | undefined;
  defaultCaption?: string | undefined;
}

export interface SendComparisonResult {
  mediaMessages: TelegramSentMessage[];
  actionMessage: TelegramSentMessage | null;
}

export interface AnswerCallbackQueryOptions {
  callbackQueryId: string;
  text?: string | undefined;
  showAlert?: boolean | undefined;
}

export interface EditMessageReplyMarkupOptions {
  chatId: string | number;
  messageId: number;
  replyMarkup: TelegramInlineKeyboardMarkup;
}

export interface DownloadFileOptions {
  fileId: string;
  destDir: string;
  fileNamePrefix?: string | undefined;
  fallbackExt?: string | undefined;
}

export interface DetectedChat {
  chatId: string;
  from: string;
}

export interface WaitForUpdatesOptions {
  offset?: number | undefined;
  chatId?: string | number | undefined;
  timeoutMs?: number | undefined;
  debounceMs?: number | undefined;
  maxWaitMs?: number | undefined;
  allowedUpdates?: string[] | undefined;
  pollTimeoutSec?: number | undefined;
  onOffset?: ((nextOffset: number) => void) | undefined;
  onError?: ((err: Error, retryInMs: number) => void) | undefined;
  stderr?: WritableOutput | undefined;
  now?: (() => number) | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
}

export interface WaitForUpdatesResult {
  updates: TelegramUpdate[];
  nextOffset: number;
  timedOut: boolean;
}

export type ReplyMediaType = 'photo' | 'video' | 'document' | 'voice' | 'audio' | 'animation';

export interface ReplyContext {
  messageId: number;
  from?: string;
  date?: string;
  text?: string;
  fileName?: string;
  mediaType?: ReplyMediaType;
  quote?: string;
}

export interface IncomingTextOrMediaEvent {
  type: 'message';
  date: string;
  from: string;
  messageId?: number;
  isVoice?: true;
  text?: string;
  photoPath?: string;
  voicePath?: string;
  videoPath?: string;
  transcriptionProvider?: string;
  replyTo?: ReplyContext;
}

export interface IncomingCallbackEvent {
  type: 'callback';
  date: string;
  from: string;
  callbackData: string;
  messageId: number | null;
}

export type IncomingMessage = IncomingTextOrMediaEvent | IncomingCallbackEvent;

export interface CoalescedBatch {
  count: number;
  from: string;
  startedAt: string | null;
  endedAt: string | null;
  combinedText: string;
  photoPaths: string[];
  voicePaths: string[];
  videoPaths: string[];
  callbackData: string[];
  messages: IncomingMessage[];
}

export type SttProvider = 'gemini' | 'openai' | 'none';

export interface TranscribeProviderOptions {
  filePath: string;
  mimeType?: string | undefined;
  apiKey: string;
  model?: string | undefined;
  prompt?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
}

export interface TranscribeProviderResult<P extends 'gemini' | 'openai' = 'gemini' | 'openai'> {
  transcript: string;
  provider: P;
  model: string;
}

export interface TranscribeAudioOptions {
  filePath: string;
  mimeType?: string | undefined;
  env?: EnvMap | undefined;
  provider?: string | undefined;
  geminiModel?: string | undefined;
  openaiModel?: string | undefined;
  prompt?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
}

export interface TranscribeAudioResult {
  transcript: string;
  provider: SttProvider;
  model?: string;
}

export interface ParsedCliOptions {
  help: boolean;
  version: boolean;
  check: boolean;
  drain: boolean;
  wait: boolean;
  typing: boolean;
  stopTyping: boolean;
  typingOnce: boolean;
  typingAction: ChatAction;
  typingTimeoutSec: number | undefined;
  autoTyping: boolean | undefined;
  keepTyping: boolean;
  batch: boolean;
  abortIfInbox: boolean;
  text: string | undefined;
  file: string | undefined;
  html: boolean;
  markdown: boolean;
  photo: string | undefined;
  document: string | undefined;
  video: string | undefined;
  compare: [string, string] | undefined;
  buttonText: string | undefined;
  buttonUrl: string | undefined;
  callbackText: string | undefined;
  callbackData: string | undefined;
  buttonsFile: string | undefined;
  callbackAckText: string;
  envFile: string | undefined;
  stateDir: string;
  timeout: number | undefined;
  debounce: number | undefined;
  maxWait: number | undefined;
}

export interface BuildInlineKeyboardOptions {
  buttonsFile?: string | undefined;
  buttonText?: string | undefined;
  buttonUrl?: string | undefined;
  callbackText?: string | undefined;
  callbackData?: string | undefined;
  cwd?: string | undefined;
}

export interface RunCliOptions {
  cwd?: string | undefined;
  baseEnv?: EnvMap | undefined;
  stdout?: WritableOutput | undefined;
  stderr?: WritableOutput | undefined;
  fetchImpl?: typeof fetch | undefined;
  now?: (() => number) | undefined;
  sleep?: ((ms: number) => Promise<void>) | undefined;
  typingController?: TypingController | undefined;
}
