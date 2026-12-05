-- toggle_server.lua - горячие клавиши управления сервером оверлея.
--
-- Скрипт только вызывает PowerShell-скрипты из папки scripts/, вся логика
-- (проверка PID, запуск, остановка) живёт там. Так Lua не приходится ни
-- читать файлы, ни разбирать командную строку.
--
-- Путь передаётся в ShellExecuteW как UTF-16: os.execute на Windows теряет
-- кириллицу в пути, а папку проекта пользователь может назвать как угодно.

local obs = obslua

local ROOT = nil
local toggle_hotkey = nil
local restart_hotkey = nil
local shell_exec = nil
local shell_open = nil

local SW_HIDE = 0

local function join(a, b)
    return a .. '\\' .. b
end

-- script_path() в OBS возвращает ПАПКУ скрипта с завершающим слешем,
-- поэтому корень проекта - на уровень выше неё (obs/ -> корень).
local function project_root()
    local dir = (script_path() or ''):gsub('[\\/]+$', '')
    local root = dir:match('^(.*)[\\/][^\\/]+$')
    -- OBS отдаёт путь с прямыми слешами, ShellExecuteW привык к обратным.
    return root and root:gsub('/', '\\')
end

local function init_shell()
    local ok, ffi = pcall(require, 'ffi')
    if not ok then
        obs.script_log(obs.LOG_WARNING,
            'OBS YM Playing: ffi недоступен, пути с кириллицей работать не будут')
        return false
    end

    local loaded, kernel32, shell32 = pcall(function()
        ffi.cdef[[
            int32_t MultiByteToWideChar(uint32_t codePage, uint32_t flags,
                const char* input, int32_t inputLen, uint16_t* output, int32_t outputLen);
            intptr_t ShellExecuteW(void* hwnd, const uint16_t* operation,
                const uint16_t* file, const uint16_t* parameters,
                const uint16_t* directory, int32_t show);
        ]]
        return ffi.load('kernel32'), ffi.load('shell32')
    end)

    if not loaded then
        obs.script_log(obs.LOG_WARNING,
            'OBS YM Playing: не удалось загрузить Win32-функции: ' .. tostring(kernel32))
        return false
    end

    local function to_wide(text)
        local size = kernel32.MultiByteToWideChar(65001, 0, text, -1, nil, 0)
        if size <= 0 then return nil end
        local buffer = ffi.new('uint16_t[?]', size)
        kernel32.MultiByteToWideChar(65001, 0, text, -1, buffer, size)
        return buffer
    end

    shell_exec = function(powershell_args)
        local file = to_wide('powershell.exe')
        local args = to_wide(powershell_args)
        if not file or not args then return false end
        return shell32.ShellExecuteW(nil, nil, file, args, nil, SW_HIDE) > 32
    end

    shell_open = function(url)
        local operation = to_wide('open')
        local target = to_wide(url)
        if not operation or not target then return false end
        return shell32.ShellExecuteW(nil, operation, target, nil, nil, 1) > 32
    end

    return true
end

local function run_script(name)
    if not ROOT then
        obs.script_log(obs.LOG_ERROR, 'OBS YM Playing: не удалось определить папку проекта')
        return
    end

    local path = join(ROOT, 'scripts\\' .. name)
    local args = string.format(
        '-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%s"', path)
    local ok = false

    if shell_exec then
        ok = shell_exec(args)
    else
        -- Резервный путь: работает, пока в пути нет не-ASCII символов.
        ok = os.execute('powershell ' .. args) == 0
    end

    if ok then
        obs.script_log(obs.LOG_INFO, 'OBS YM Playing: выполнен ' .. name)
    else
        obs.script_log(obs.LOG_ERROR, 'OBS YM Playing: не удалось выполнить ' .. name)
    end
end

local function on_toggle(pressed)
    if not pressed then return end
    run_script('toggle-server.ps1')
end

local function on_restart(pressed)
    if not pressed then return end
    run_script('restart-server.ps1')
end

local PANEL_URL = 'http://127.0.0.1:3000/panel'

local function open_panel()
    if shell_open and shell_open(PANEL_URL) then
        obs.script_log(obs.LOG_INFO, 'OBS YM Playing: открыта панель управления')
    else
        os.execute('start "" "' .. PANEL_URL .. '"')
    end
end

-- Кнопки ниже живут в окне «Сервис → Скрипты»: OBS строит UI свойств
-- скрипта нативно, поэтому управление сервером доступно без дока.

local function on_button_enable(props, prop)
    run_script('enable-server.ps1')
    return false
end

local function on_button_disable(props, prop)
    run_script('disable-server.ps1')
    return false
end

local function on_button_restart(props, prop)
    run_script('restart-server.ps1')
    return false
end

local function on_button_panel(props, prop)
    open_panel()
    return false
end

function script_properties()
    local props = obs.obs_properties_create()

    obs.obs_properties_add_text(props, 'info',
        'Сервер: ' .. PANEL_URL .. '\n' ..
        'Оверлей: http://127.0.0.1:3000/\n\n' ..
        'Кнопки срабатывают сразу. Состояние видно в панели (док OBS YM Playing).',
        obs.OBS_TEXT_INFO)

    obs.obs_properties_add_button(props, 'enable', 'Включить сервер', on_button_enable)
    obs.obs_properties_add_button(props, 'disable', 'Выключить сервер', on_button_disable)
    obs.obs_properties_add_button(props, 'restart', 'Перезапустить сервер', on_button_restart)
    obs.obs_properties_add_button(props, 'panel', 'Открыть панель управления', on_button_panel)

    return props
end

function script_description()
    return [[
Управляет локальным сервером оверлея «OBS YM Playing».

Кнопки - прямо здесь, ниже описания (Сервис → Скрипты → этот скрипт).
Горячие клавиши задаются в этом же окне (кнопка рядом с названием).
Сервер слушает http://127.0.0.1:3000 - этот адрес указывается в источнике «Браузер» в OBS.

• Включить/выключить - включает или останавливает опрос SMTC.
• Перезапустить - принудительно поднимает сервер заново (если завис).
• Открыть панель - та же панель, что и в доке, в браузере.

Панель-док: http://127.0.0.1:3000/panel
Вид → Панели → OBS YM Playing.
]]
end

function script_load(settings)
    ROOT = project_root()
    init_shell()

    toggle_hotkey = obs.obs_hotkey_register_frontend(
        'ym_now_playing_toggle',
        'OBS YM Playing: включить/выключить оверлей',
        on_toggle)
    restart_hotkey = obs.obs_hotkey_register_frontend(
        'ym_now_playing_restart',
        'OBS YM Playing: перезапустить сервер',
        on_restart)

    local saved_toggle = obs.obs_data_get_array(settings, 'toggle_hotkey')
    if saved_toggle ~= nil then
        obs.obs_hotkey_load(toggle_hotkey, saved_toggle)
        obs.obs_data_array_release(saved_toggle)
    end

    local saved_restart = obs.obs_data_get_array(settings, 'restart_hotkey')
    if saved_restart ~= nil then
        obs.obs_hotkey_load(restart_hotkey, saved_restart)
        obs.obs_data_array_release(saved_restart)
    end

    obs.script_log(obs.LOG_INFO, 'OBS YM Playing: папка проекта - ' .. tostring(ROOT))
end

function script_save(settings)
    local toggle_array = obs.obs_hotkey_save(toggle_hotkey)
    obs.obs_data_set_array(settings, 'toggle_hotkey', toggle_array)
    obs.obs_data_array_release(toggle_array)

    local restart_array = obs.obs_hotkey_save(restart_hotkey)
    obs.obs_data_set_array(settings, 'restart_hotkey', restart_array)
    obs.obs_data_array_release(restart_array)
end
