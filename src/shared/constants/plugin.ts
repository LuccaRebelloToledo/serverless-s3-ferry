export const PLUGIN_KEY = 's3Ferry';
export const PROVIDER_NAME = 'aws';
export const IS_OFFLINE_ENV = 'IS_OFFLINE';
export const DEFAULT_PRE_COMMAND_TIMEOUT = 600; // seconds
export const ONLY_FOR_STAGE_KEY = 'OnlyForStage';
// `exclude` can allow these again
export const SECRET_FILES = ['.env', '.env.*', '.npmrc', '.aws/', '.ssh/'];
export const DEFAULT_EXCLUDE = [...SECRET_FILES, '.git', '.DS_Store'];
export const PROGRESS_STEP = 10;
export const TRUE_STRING = 'TRUE';
