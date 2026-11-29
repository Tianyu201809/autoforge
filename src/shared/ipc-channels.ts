export const IPC = {

  SCRIPTS_LIST: 'scripts:list',

  SCRIPTS_GET: 'scripts:get',

  SCRIPTS_IMPORT: 'scripts:import',

  SCRIPTS_INSPECT_IMPORT: 'scripts:inspect-import',

  SCRIPTS_EXPORT_ZIP: 'scripts:export-zip',

  SCRIPTS_EXPORT_PREVIEW: 'scripts:export-preview',

  SCRIPTS_UPDATE: 'scripts:update',

  SCRIPTS_DELETE: 'scripts:delete',

  SCRIPTS_TOGGLE_STAR: 'scripts:toggle-star',

  SCRIPTS_TOGGLE_ARCHIVE: 'scripts:toggle-archive',

  SCRIPTS_OPEN_FILE_DIALOG: 'scripts:open-file-dialog',

  SCRIPTS_OPEN_DIR_DIALOG: 'scripts:open-dir-dialog',

  SCRIPTS_OPEN_ATTACHMENT_DIALOG: 'scripts:open-attachment-dialog',
  SCRIPTS_STAGE_ATTACHMENTS: 'scripts:stage-attachments',
  SCRIPTS_REMOVE_ATTACHMENT: 'scripts:remove-attachment',

  SCRIPTS_GET_CONTENT: 'scripts:get-content',

  SCRIPTS_SET_CONTENT: 'scripts:set-content',
  SCRIPTS_LIST_FILES: 'scripts:list-files',
  SCRIPTS_READ_FILE: 'scripts:read-file',
  SCRIPTS_WRITE_FILE: 'scripts:write-file',

  SCRIPTS_INSTALL_DEPS: 'scripts:install-deps',
  SCRIPTS_SET_ENV_CONFIG: 'scripts:set-env-config',
  SCRIPTS_SET_PARAMS: 'scripts:set-params',

  SCRIPTS_UPDATE_META: 'scripts:update-meta',
  SCRIPTS_GET_INSTANCE_SLOTS: 'scripts:get-instance-slots',
  SCRIPTS_SET_INSTANCE_SLOTS: 'scripts:set-instance-slots',

  CATEGORIES_LIST: 'categories:list',

  CATEGORIES_CREATE: 'categories:create',

  CATEGORIES_UPDATE: 'categories:update',

  CATEGORIES_DELETE: 'categories:delete',



  ENV_LIST: 'env:list',

  ENV_ENCRYPTION_AVAILABLE: 'env:encryption-available',

  ENV_CREATE: 'env:create',

  ENV_UPDATE: 'env:update',

  ENV_DELETE: 'env:delete',



  RUNNER_START: 'runner:start',

  RUNNER_STOP: 'runner:stop',
  RUNNER_START_BATCH: 'runner:start-batch',
  RUNNER_STOP_BY_SCRIPT: 'runner:stop-by-script',

  RUNNER_LIST_SESSIONS: 'runner:list-sessions',

  RUNNER_GET_SESSION: 'runner:get-session',

  HISTORY_QUERY: 'history:query',
  HISTORY_QUERY_PAGE: 'history:query-page',
  HISTORY_FOR_SCRIPT: 'history:for-script',
  HISTORY_TODAY_COUNT: 'history:today-count',
  HISTORY_DELETE: 'history:delete',
  HISTORY_DELETE_MANY: 'history:delete-many',



  CONFIG_GET: 'config:get',

  CONFIG_SET: 'config:set',

  AI_PROFILES_LIST: 'ai:profiles:list',
  AI_PROFILES_UPSERT: 'ai:profiles:upsert',
  AI_PROFILES_DELETE: 'ai:profiles:delete',
  AI_PROFILES_SET_ACTIVE: 'ai:profiles:set-active',
  AI_PROFILES_SET_CREDENTIALS: 'ai:profiles:set-credentials',
  AI_PROFILES_CLEAR_CREDENTIALS: 'ai:profiles:clear-credentials',
  AI_PROFILES_TEST: 'ai:profiles:test',
  AI_PRESETS_LIST: 'ai:presets:list',

  AI_PROJECT_PICK_FOLDER: 'ai:project:pick-folder',
  AI_PROJECTS_LIST: 'ai:projects:list',
  AI_PROJECT_GET: 'ai:project:get',
  AI_PROJECT_TURNS_LIST: 'ai:project:turns:list',
  AI_PROJECT_CREATE: 'ai:project:create',
  AI_PROJECT_RENAME: 'ai:project:rename',
  AI_PROJECT_SET_PINNED: 'ai:project:set-pinned',
  AI_PROJECT_REMOVE: 'ai:project:remove',
  AI_PROJECT_EXPORT_TURNS: 'ai:project:export-turns',
  AI_PROJECT_ATTACHMENTS_PICK: 'ai:project:attachments:pick',
  AI_PROJECT_ATTACHMENT_PREVIEW: 'ai:project:attachment:preview',
  AI_PROJECT_ATTACHMENT_REMOVE: 'ai:project:attachment:remove',
  AI_PROJECT_START_TURN: 'ai:project:start-turn',
  AI_PROJECT_IMPORT: 'ai:project:import',
  AI_PROJECT_CANCEL_TURN: 'ai:project:cancel-turn',
  AI_AGENT_CLI_DISCOVER: 'ai:agent-cli:discover',
  EVENT_AI_AGENT: 'event:ai-agent',

  HUB_SESSION: 'hub:session',
  HUB_LOGIN: 'hub:login',
  HUB_BEGIN_AUTHORIZATION: 'hub:begin-authorization',
  HUB_CANCEL_AUTHORIZATION: 'hub:cancel-authorization',
  HUB_LOGOUT: 'hub:logout',
  HUB_LIST_TEAMS: 'hub:list-teams',
  HUB_LIST_PLUGINS: 'hub:list-plugins',
  HUB_GET_PLUGIN: 'hub:get-plugin',
  HUB_INSTALL_PLUGIN: 'hub:install-plugin',

  MCP_GET_STATUS: 'mcp:get-status',

  MCP_SET_ENABLED: 'mcp:set-enabled',

  MCP_ROTATE_TOKEN: 'mcp:rotate-token',

  MCP_GET_CLIENT_CONFIG: 'mcp:get-client-config',



  DEPS_INSTALL_GLOBAL: 'deps:install-global',
  DEPS_LIST_GLOBAL: 'deps:list-global',
  DEPS_REMOVE_GLOBAL: 'deps:remove-global',

  EXAMPLES_LIST: 'examples:list',
  EXAMPLES_IMPORT: 'examples:import',
  DEV_GUIDE_GET: 'dev-guide:get',
  DEV_GUIDE_SKILL_CREATE_GET: 'dev-guide:skill-create:get',



  SYSTEM_MEMORY: 'system:memory',

  SYSTEM_BROWSER_STATUS: 'system:browser-status',

  SYSTEM_OPEN_PATH: 'system:open-path',

  SYSTEM_OPEN_EXTERNAL: 'system:open-external',

  SYSTEM_USER_DATA_PATH: 'system:user-data-path',

  SYSTEM_PICK_EXTERNAL_EDITOR: 'system:pick-external-editor',

  SYSTEM_OPEN_IN_EXTERNAL_EDITOR: 'system:open-in-external-editor',

  SYSTEM_PYTHON_DETECT: 'system:python-detect',

  SYSTEM_PICK_PYTHON: 'system:pick-python',



  EVENT_LOG: 'event:log',

  EVENT_SESSION: 'event:session',

  EVENT_LIFECYCLE: 'event:lifecycle',

  TERMINAL_OPEN: 'terminal:open',
  TERMINAL_CLOSE: 'terminal:close',
  TERMINAL_TOGGLE_PIN: 'terminal:toggle-pin',
  TERMINAL_IS_OPEN: 'terminal:is-open',
  TERMINAL_IS_PINNED: 'terminal:is-pinned',
  EVENT_TERMINAL_CLOSED: 'terminal:closed',

  EDITOR_OPEN: 'editor:open',
  EDITOR_CLOSE: 'editor:close',
  EDITOR_TOGGLE_PIN: 'editor:toggle-pin',
  EDITOR_IS_OPEN: 'editor:is-open',
  EDITOR_IS_PINNED: 'editor:is-pinned',
  EDITOR_GET_SESSION: 'editor:get-session',
  EDITOR_SYNC: 'editor:sync',
  EDITOR_NOTIFY_SAVED: 'editor:notify-saved',
  EVENT_EDITOR_INIT: 'event:editor-init',
  EVENT_EDITOR_SYNC: 'event:editor-sync',
  EVENT_EDITOR_SAVED: 'event:editor-saved',
  EVENT_EDITOR_CLOSED: 'event:editor-closed',

  WINDOW_SHOW: 'window:show',
  WINDOW_HIDE: 'window:hide',
  WINDOW_TOGGLE: 'window:toggle',
  WINDOW_TOGGLE_PIN: 'window:toggle-pin',
  WINDOW_IS_PINNED: 'window:is-pinned',
  WINDOW_GET_MODE: 'window:get-mode',
  WINDOW_SET_MODE: 'window:set-mode',
  EVENT_WINDOW_MODE: 'event:window-mode',

  EVENT_HUB_SCRIPT_INSTALLED: 'event:hub-script-installed',
  EVENT_HUB_INSTALL_PROGRESS: 'event:hub-install-progress',
  EVENT_HUB_AUTHORIZED: 'event:hub-authorized',

  EVENT_MCP_STATUS: 'event:mcp-status'

} as const



export type IpcChannel = (typeof IPC)[keyof typeof IPC]
