// DSlite (escritorio): una ventana que carga el front compilado.
// Cerrar la ventana NO sale de la app: queda en segundo plano en la bandeja
// del sistema (como Discord), con la voz y las notificaciones funcionando.
// Desde el ícono de la bandeja: Abrir DSlite / Salir.
// Los atajos de teclado (mute / push-to-talk / yell) se registran a nivel
// sistema operativo (global-shortcut), así que funcionan con la ventana
// oculta o minimizada; el front los configura con `set_hotkeys`.
// El icono de la bandeja cambia con el estado del micrófono (`set_tray_state`):
// normal, muteado (micrófono con barra roja) o ensordecido (bocina con barra).
// En el mezclador de volumen de Windows, la sesión de audio de WebView2 se
// renombra a "DSlite" con nuestro icono (hilo `start_mixer_naming_thread`):
// sin esto Windows la muestra como "Microsoft Edge WebView2".
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    collections::HashMap,
    str::FromStr,
    sync::Mutex,
};

use tauri::{
    image::Image,
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent},
    Emitter, Manager, State, WindowEvent,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

/// Mapa de atajo -> accion ("mute" | "ptt" | "yell-toggle" | "yell-ptt"),
/// registrado desde el front segun la configuracion del usuario.
struct HotkeyMap(Mutex<HashMap<Shortcut, String>>);

/// Handle del icono de la bandeja, para cambiar su imagen segun el estado
/// del microfono (normal / muteado / ensordecido).
struct TrayState(Mutex<Option<TrayIcon>>);

/// Registra los atajos globales. Devuelve la lista de errores por atajo
/// (vacia si todo registro bien): un atajo invalido o ocupado por otra app
/// ya no aborta el registro de los demas.
#[tauri::command]
fn set_hotkeys(
    app: tauri::AppHandle,
    state: State<'_, HotkeyMap>,
    mute_key: Option<String>,
    ptt_key: Option<String>,
    yell_toggle_key: Option<String>,
    yell_ptt_key: Option<String>,
) -> Result<Vec<String>, String> {
    let mut errors: Vec<String> = Vec::new();
    let mut wanted: HashMap<Shortcut, String> = HashMap::new();
    let pairs = [
        ("mute", mute_key),
        ("ptt", ptt_key),
        ("yell-toggle", yell_toggle_key),
        ("yell-ptt", yell_ptt_key),
    ];
    for (id, combo) in pairs {
        if let Some(c) = combo {
            if !c.is_empty() {
                match Shortcut::from_str(&c) {
                    Ok(shortcut) => {
                        wanted.insert(shortcut, id.to_string());
                    }
                    Err(e) => errors.push(format!("{id} ({c}): {e}")),
                }
            }
        }
    }
    let global = app.global_shortcut();
    if let Err(e) = global.unregister_all() {
        errors.push(format!("al desregistrar: {e}"));
    }
    let mut registered: HashMap<Shortcut, String> = HashMap::new();
    for (shortcut, id) in &wanted {
        match global.register(*shortcut) {
            Ok(()) => {
                registered.insert(*shortcut, id.clone());
            }
            Err(e) => errors.push(format!("{id}: {e}")),
        }
    }
    *state.0.lock().unwrap() = registered;
    Ok(errors)
}

/// Cambia el icono (y el tooltip) de la bandeja segun el estado:
/// "normal" | "muted" (microfono con barra roja) | "deafened" (bocina con barra roja).
#[tauri::command]
fn set_tray_state(
    tray_state: State<'_, TrayState>,
    state: String,
) -> Result<(), String> {
    let (bytes, tooltip): (&[u8], &str) = match state.as_str() {
        "muted" => (
            include_bytes!("../icons/tray-muted.png"),
            "DSlite — Micrófono muteado",
        ),
        "deafened" => (
            include_bytes!("../icons/tray-deafened.png"),
            "DSlite — Ensordecido (sin audio)",
        ),
        _ => (include_bytes!("../icons/icon.png"), "DSlite"),
    };
    let icon = Image::from_bytes(bytes).map_err(|e| e.to_string())?;
    if let Some(tray) = tray_state.0.lock().unwrap().as_ref() {
        tray.set_icon(Some(icon)).map_err(|e| e.to_string())?;
        let _ = tray.set_tooltip(Some(tooltip));
    }
    Ok(())
}

/// Nombre e icono correctos en el mezclador de volumen de Windows.
///
/// El audio lo reproduce el proceso hijo de WebView2 (msedgewebview2.exe),
/// así que Windows lo identifica como "Microsoft Edge WebView2" (pedido
/// upstream abierto desde 2022, sin API oficial). Workaround con la Core
/// Audio API: enumerar las sesiones del endpoint por defecto, quedarse con
/// las de procesos descendientes del nuestro (el WebView2 propio, no el de
/// otras apps) y aplicarles SetDisplayName("DSlite") + SetIconPath(este
/// mismo .exe, que lleva el icono embebido). Se repasa cada segundo porque
/// la sesión recién aparece cuando suena algo por primera vez; a cada
/// sesión se le reaplica como mucho una vez por minuto.
#[cfg(target_os = "windows")]
fn start_mixer_naming_thread() {
    use std::collections::{HashMap, HashSet};

    // pid -> ppid, desde el snapshot de procesos del sistema.
    fn process_parents() -> HashMap<u32, u32> {
        use windows::Win32::System::Diagnostics::ToolHelp::{
            CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
            TH32CS_SNAPPROCESS,
        };
        let mut parents = HashMap::new();
        unsafe {
            if let Ok(snapshot) =
                CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
            {
                let mut entry = PROCESSENTRY32W::default();
                entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
                if Process32FirstW(snapshot, &mut entry).is_ok() {
                    loop {
                        parents.insert(entry.th32ProcessID, entry.th32ParentProcessID);
                        if Process32NextW(snapshot, &mut entry).is_err() {
                            break;
                        }
                    }
                }
                let _ = windows::Win32::Foundation::CloseHandle(snapshot);
            }
        }
        parents
    }

    std::thread::spawn(move || {
        use std::time::{Duration, Instant};
        use windows::Win32::Media::Audio::{
            eMultimedia, eRender, IAudioSessionControl2, IAudioSessionManager2,
            IMMDeviceEnumerator, MMDeviceEnumerator,
        };
        use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED, CLSCTX_ALL};
        use windows::core::Interface;

        unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
        }
        let exe_path = std::env::current_exe()
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_default();
        if exe_path.is_empty() {
            return;
        }
        let my_pid = std::process::id();
        let display_name = windows::core::HSTRING::from("DSlite");
        let icon_path = windows::core::HSTRING::from(exe_path.as_str());
        let mut applied: HashMap<u32, Instant> = HashMap::new();

        loop {
            // PIDs cuyo ancestro (subiendo la cadena de padres) somos nosotros.
            let parents = process_parents();
            let mut descendants: HashSet<u32> = HashSet::new();
            for &pid in parents.keys() {
                if pid == my_pid {
                    continue;
                }
                let mut cur = pid;
                for _ in 0..32 {
                    match parents.get(&cur) {
                        Some(&ppid) if ppid == my_pid => {
                            descendants.insert(pid);
                            break;
                        }
                        Some(&ppid) if ppid != 0 => cur = ppid,
                        _ => break,
                    }
                }
            }

            unsafe {
                if let Ok(enumerator) =
                    windows::core::create_instance::<IMMDeviceEnumerator>(&MMDeviceEnumerator)
                {
                    if let Ok(device) =
                        enumerator.GetDefaultAudioEndpoint(eRender, eMultimedia)
                    {
                        if let Ok(manager) =
                            device.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None)
                        {
                            if let Ok(sessions) = manager.GetSessionEnumerator() {
                                if let Ok(count) = sessions.GetCount() {
                                    for i in 0..count {
                                        if let Ok(control) = sessions.GetSession(i) {
                                            if let Ok(control2) =
                                                control.cast::<IAudioSessionControl2>()
                                            {
                                                if let Ok(pid) = control2.GetProcessId() {
                                                    if pid == 0 || !descendants.contains(&pid) {
                                                        continue;
                                                    }
                                                    let due = match applied.get(&pid) {
                                                        None => true,
                                                        Some(t) => {
                                                            t.elapsed() >= Duration::from_secs(60)
                                                        }
                                                    };
                                                    if due {
                                                        let _ = control.SetDisplayName(
                                                            &display_name,
                                                            std::ptr::null(),
                                                        );
                                                        let _ = control.SetIconPath(
                                                            &icon_path,
                                                            std::ptr::null(),
                                                        );
                                                        applied.insert(pid, Instant::now());
                                                    }
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            std::thread::sleep(Duration::from_millis(1000));
        }
    });
}

#[cfg(not(target_os = "windows"))]
fn start_mixer_naming_thread() {}

/// Hook de teclado de bajo nivel (WH_KEYBOARD_LL): OBSERVA las teclas sin
/// bloquearlas jamás. La tecla sigue llegando a la app enfocada (escribe,
/// actúa) y además dispara la acción en DSlite, igual que el push-to-talk
/// de Discord. RegisterHotKey, en cambio, se traga la tecla en todo el
/// sistema (por eso las teclas asignadas "no se podían usar" en otras apps).
#[cfg(target_os = "windows")]
mod keyboard_hook {
    use std::collections::{HashMap, VecDeque};
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::sync::{Mutex, OnceLock};

    use tauri::Emitter;
    use windows::Win32::Foundation::{LPARAM, LRESULT, WPARAM};
    use windows::Win32::System::Com::{CoInitializeEx, COINIT_MULTITHREADED};
    use windows::Win32::System::LibraryLoader::GetModuleHandleW;
    use windows::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState;
    use windows::Win32::UI::WindowsAndMessaging::{
        CallNextHookEx, DispatchMessageW, GetMessageW, PeekMessageW, SetWindowsHookExW,
        TranslateMessage, UnhookWindowsHookEx, HC_ACTION, KBDLLHOOKSTRUCT, LLKHF_INJECTED, MSG,
        PM_NOREMOVE, WH_KEYBOARD_LL, WM_KEYDOWN, WM_KEYUP, WM_SYSKEYDOWN, WM_SYSKEYUP,
    };

    const MOD_CTRL: u8 = 1;
    const MOD_ALT: u8 = 2;
    const MOD_SHIFT: u8 = 4;
    const MOD_WIN: u8 = 8;

    #[derive(Default)]
    struct State {
        // (vk, modificadores) -> acción
        bindings: HashMap<(u16, u8), String>,
        // vk -> acción en curso (para soltar bien aunque cambien los bindings)
        active: HashMap<u16, String>,
    }

    static STATE: OnceLock<Mutex<State>> = OnceLock::new();
    static APP: OnceLock<tauri::AppHandle> = OnceLock::new();
    static STATUS: OnceLock<Mutex<String>> = OnceLock::new();
    static FIRST_CALLBACK: AtomicBool = AtomicBool::new(false);
    static QUEUE: OnceLock<Mutex<VecDeque<(String, bool)>>> = OnceLock::new();
    static CALLBACK_COUNT: AtomicUsize = AtomicUsize::new(0);

    fn queue() -> &'static Mutex<VecDeque<(String, bool)>> {
        QUEUE.get_or_init(|| Mutex::new(VecDeque::new()))
    }

    fn state() -> &'static Mutex<State> {
        STATE.get_or_init(|| Mutex::new(State::default()))
    }

    fn status_text() -> &'static Mutex<String> {
        STATUS.get_or_init(|| Mutex::new("sin datos todavía".to_string()))
    }

    pub fn status() -> String {
        status_text().lock().unwrap().clone()
    }

    /// Estado visible para el front (evento hook_status + comando de lectura).
    fn set_status(text: String) {
        *status_text().lock().unwrap() = text.clone();
        if let Some(app) = APP.get() {
            let _ = app.emit("hook_status", serde_json::json!({ "status": text }));
        }
    }

    /// Log en %LOCALAPPDATA%\DSlite\hook.log para diagnosticar en la PC real.
    fn log_line(msg: &str) {
        use std::io::Write;
        let base = std::env::var("LOCALAPPDATA")
            .map(std::path::PathBuf::from)
            .unwrap_or_else(|_| std::env::temp_dir());
        let dir = base.join("DSlite");
        if std::fs::create_dir_all(&dir).is_err() {
            return;
        }
        let ts = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or(0);
        if let Ok(mut f) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(dir.join("hook.log"))
        {
            let _ = writeln!(f, "[{ts}] {msg}");
        }
    }

    /// Traduce el nombre lógico de la tecla (como lo guarda el front:
    /// "M", "Ñ", "|", "F9", "ArrowLeft"...) a su código virtual de Windows.
    fn vk_for_key(name: &str) -> Option<u16> {
        match name {
            "Space" => Some(0x20),
            "Escape" => Some(0x1B),
            "Tab" => Some(0x09),
            "Backspace" => Some(0x08),
            "Enter" | "Return" => Some(0x0D),
            "Delete" => Some(0x2E),
            "ArrowLeft" => Some(0x25),
            "ArrowUp" => Some(0x26),
            "ArrowRight" => Some(0x27),
            "ArrowDown" => Some(0x28),
            "Ñ" | "ñ" => Some(0xBA), // VK_OEM_1: en layout español es la Ñ
            "|" => Some(0xDC),       // VK_OEM_5: en layout español es la |
            "," => Some(0xBC),
            "." => Some(0xBE),
            "-" => Some(0xBD),
            "=" => Some(0xBB),
            ";" => Some(0xBA),
            "'" => Some(0xDE),
            "/" => Some(0xBF),
            "\\" => Some(0xDC),
            "[" => Some(0xDB),
            "]" => Some(0xDD),
            "`" => Some(0xC0),
            _ => {
                let mut chars = name.chars();
                let c = chars.next()?;
                if chars.next().is_some() {
                    // F1..F12
                    if let Some(n) =
                        name.strip_prefix('F').and_then(|s| s.parse::<u16>().ok())
                    {
                        if (1..=12).contains(&n) {
                            return Some(0x70 + n - 1);
                        }
                    }
                    return None;
                }
                match c {
                    'a'..='z' => Some(c.to_ascii_uppercase() as u16),
                    'A'..='Z' => Some(c as u16),
                    '0'..='9' => Some(c as u16),
                    _ => None,
                }
            }
        }
    }

    fn parse_combo(combo: &str) -> Option<(u16, u8)> {
        let parts: Vec<&str> = combo.split('+').collect();
        if parts.is_empty() || parts.iter().any(|p| p.is_empty()) {
            return None;
        }
        let (mod_parts, key_parts) = parts.split_at(parts.len() - 1);
        let mut mods = 0u8;
        for p in mod_parts {
            match *p {
                "Control" => mods |= MOD_CTRL,
                "Alt" => mods |= MOD_ALT,
                "Shift" => mods |= MOD_SHIFT,
                "Meta" => mods |= MOD_WIN,
                _ => return None,
            }
        }
        Some((vk_for_key(key_parts[0])?, mods))
    }

    /// Reemplaza todos los bindings. Devuelve errores por acción.
    pub fn set_keys(pairs: [(&str, Option<String>); 4]) -> Vec<String> {
        let mut errors = Vec::new();
        let mut bindings: HashMap<(u16, u8), String> = HashMap::new();
        for (id, combo) in pairs {
            if let Some(c) = combo {
                if c.is_empty() {
                    continue;
                }
                match parse_combo(&c) {
                    Some(key) => {
                        bindings.insert(key, id.to_string());
                    }
                    None => errors.push(format!("{id} ({c}): tecla no reconocida")),
                }
            }
        }
        let count = bindings.len();
        {
            let mut st = state().lock().unwrap();
            st.bindings = bindings;
            st.active.clear();
        }
        log_line(&format!("set_hook_keys: {count} binding(s), errores: {errors:?}"));
        set_status(format!("Hook activo · {count} tecla(s) observadas durante la llamada"));
        errors
    }

    fn current_mods() -> u8 {
        let mut m = 0u8;
        unsafe {
            if GetAsyncKeyState(0x11) < 0 {
                m |= MOD_CTRL;
            }
            if GetAsyncKeyState(0x12) < 0 {
                m |= MOD_ALT;
            }
            if GetAsyncKeyState(0x10) < 0 {
                m |= MOD_SHIFT;
            }
            if GetAsyncKeyState(0x5B) < 0 || GetAsyncKeyState(0x5C) < 0 {
                m |= MOD_WIN;
            }
        }
        m
    }

    /// El callback NUNCA hace IPC directo (bloquearse en el callback puede
    /// superar el timeout interno de Windows y el hook se retira en
    /// silencio): solo encola y un hilo aparte reenvía al front.
    fn emit(id: &str, pressed: bool) {
        queue().lock().unwrap().push_back((id.to_string(), pressed));
    }

    fn forwarder_loop() {
        loop {
            let item = queue().lock().unwrap().pop_front();
            match item {
                Some((id, pressed)) => {
                    if let Some(app) = APP.get() {
                        let _ = app.emit(
                            "hotkey",
                            serde_json::json!({
                                "id": id,
                                "state": if pressed { "pressed" } else { "released" }
                            }),
                        );
                    }
                    set_status(format!(
                        "Hook activo · última tecla: {id} ({})",
                        if pressed { "presionada" } else { "soltada" }
                    ));
                }
                None => std::thread::sleep(std::time::Duration::from_millis(5)),
            }
        }
    }

    unsafe extern "system" fn hook_proc(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
        unsafe {
            if code == HC_ACTION as i32 {
                let kb = &*(lparam.0 as *const KBDLLHOOKSTRUCT);
                if !kb.flags.contains(LLKHF_INJECTED) {
                    let vk = kb.vkCode as u16;
                    let msg = wparam.0 as u32;
                    let is_down = msg == WM_KEYDOWN || msg == WM_SYSKEYDOWN;
                    let is_up = msg == WM_KEYUP || msg == WM_SYSKEYUP;
                    if is_down || is_up {
                        let mods = if is_down { current_mods() } else { 0 };
                        let action = {
                            let mut st = state().lock().unwrap();
                            if is_down {
                                // Repetido automático: ya está activa, no repetir.
                                let found = st.bindings.get(&(vk, mods)).cloned();
                                match found {
                                    Some(id) if !st.active.contains_key(&vk) => {
                                        st.active.insert(vk, id.clone());
                                        Some(id)
                                    }
                                    _ => None,
                                }
                            } else {
                                st.active.remove(&vk)
                            }
                        };
                        if let Some(id) = action {
                            if is_down && !FIRST_CALLBACK.swap(true, Ordering::SeqCst) {
                                log_line(&format!("hook callback OK (vk={vk:x}, accion={id})"));
                            }
                            emit(&id, is_down);
                        } else if is_down {
                            // Diagnóstico: pulsaciones que llegan al hook sin
                            // coincidir con ningún binding (solo las primeras 10).
                            let n = CALLBACK_COUNT.fetch_add(1, Ordering::SeqCst);
                            if n < 10 {
                                let blen = state().lock().unwrap().bindings.len();
                                log_line(&format!(
                                    "callback sin match vk={vk:x} mods={mods} (bindings={blen})"
                                ));
                            }
                        }
                        // La tecla SIGUE su curso a la app enfocada: nunca se suprime.
                    }
                }
            }
            CallNextHookEx(None, code, wparam, lparam)
        }
    }

    pub fn start(app: tauri::AppHandle) {
        let _ = APP.set(app);
        std::thread::spawn(forwarder_loop);
        std::thread::spawn(move || unsafe {
            let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
            let mut msg: MSG = std::mem::zeroed();
            // Crear la cola de mensajes ANTES de instalar el hook: sin cola,
            // el sistema no entrega los callbacks a este hilo.
            let _ = PeekMessageW(&mut msg, None, 0, 0, PM_NOREMOVE);

            // hMod=NULL primero (el proc vive en este exe); si Windows lo
            // rechaza, reintentar con el handle del módulo del proceso.
            let hook = match SetWindowsHookExW(WH_KEYBOARD_LL, Some(hook_proc), None, 0) {
                Ok(h) => Ok(h),
                Err(e1) => {
                    log_line(&format!("SetWindowsHookExW (hMod=NULL) falló: {e1:?}"));
                    match GetModuleHandleW(windows::core::PCWSTR::null()) {
                        Ok(module) => {
                            SetWindowsHookExW(WH_KEYBOARD_LL, Some(hook_proc), Some(module.into()), 0)
                        }
                        Err(e2) => Err(e2),
                    }
                }
            };
            let hook = match hook {
                Ok(h) => h,
                Err(e) => {
                    log_line(&format!("FALLO al instalar el hook: {e:?}"));
                    set_status(format!("FALLÓ al instalar el hook de teclado: {e}"));
                    return;
                }
            };
            log_line("hook instalado OK");
            set_status("Hook de teclado instalado ✓".to_string());

            loop {
                let r = GetMessageW(&mut msg, None, 0, 0);
                if r.0 == 0 {
                    break; // WM_QUIT
                }
                if r.0 < 0 {
                    // Error transitorio: no matar el hilo (y por ende el hook).
                    log_line("GetMessageW devolvió error; se sigue bombeando");
                    std::thread::sleep(std::time::Duration::from_millis(100));
                    continue;
                }
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
            let _ = UnhookWindowsHookEx(hook);
        });
    }
}

/// Registra las teclas que el hook va a observar (combos lógicos del front,
/// ej. "Control+Shift+M", "V", "Ñ"). Solo durante una llamada: fuera de la
/// llamada el hook no tiene bindings y no dispara nada.
#[cfg(target_os = "windows")]
#[tauri::command]
fn set_hook_keys(
    mute_key: Option<String>,
    ptt_key: Option<String>,
    yell_toggle_key: Option<String>,
    yell_ptt_key: Option<String>,
) -> Result<Vec<String>, String> {
    Ok(keyboard_hook::set_keys([
        ("mute", mute_key),
        ("ptt", ptt_key),
        ("yell-toggle", yell_toggle_key),
        ("yell-ptt", yell_ptt_key),
    ]))
}

#[cfg(not(target_os = "windows"))]
#[tauri::command]
fn set_hook_keys(
    _mute_key: Option<String>,
    _ptt_key: Option<String>,
    _yell_toggle_key: Option<String>,
    _yell_ptt_key: Option<String>,
) -> Result<Vec<String>, String> {
    Ok(Vec::new())
}

/// Último estado del hook (instalación, bindings, primera pulsación),
/// para mostrarlo en Configuración → Sonido al diagnosticar.
#[cfg(target_os = "windows")]
#[tauri::command]
fn get_hook_status() -> String {
    keyboard_hook::status()
}

#[cfg(not(target_os = "windows"))]
#[tauri::command]
fn get_hook_status() -> String {
    "no disponible en esta plataforma".to_string()
}

fn show_main_window(app: &tauri::AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    let state = app.state::<HotkeyMap>();
                    let id = state.0.lock().unwrap().get(shortcut).cloned();
                    if let Some(id) = id {
                        let pressed = event.state() == ShortcutState::Pressed;
                        let _ = app.emit(
                            "hotkey",
                            serde_json::json!({
                                "id": id,
                                "state": if pressed { "pressed" } else { "released" }
                            }),
                        );
                    }
                })
                .build(),
        )
        .manage(HotkeyMap(Mutex::new(HashMap::new())))
        .manage(TrayState(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![
            set_hotkeys,
            set_tray_state,
            set_hook_keys,
            get_hook_status
        ])
        .setup(|app| {
            // Que el mezclador de volumen nos nombre "DSlite" (no WebView2).
            start_mixer_naming_thread();

            // Hook de teclado que observa sin bloquear (como Discord):
            // las teclas asignadas siguen llegando a las demás apps.
            #[cfg(target_os = "windows")]
            keyboard_hook::start(app.app_handle().clone());

            // Al cerrar con la X: ocultar en la bandeja en vez de salir.
            let window = app
                .get_webview_window("main")
                .expect("ventana principal no encontrada");
            let tray_window = window.clone();
            window.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = tray_window.hide();
                }
            });

            // Icono en la bandeja del sistema con menu Abrir / Salir.
            let open_item = MenuItem::with_id(app, "open", "Abrir DSlite", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "Salir", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&open_item, &quit_item])?;
            let icon = Image::from_bytes(include_bytes!("../icons/icon.png"))?;
            let tray = TrayIconBuilder::with_id("main-tray")
                .icon(icon)
                .tooltip("DSlite")
                .menu(&menu)
                .show_menu_on_left_click(true)
                .on_menu_event(|app, event| match event.id().as_ref() {
                    "open" => show_main_window(app),
                    "quit" => app.exit(0),
                    _ => {}
                })
                .on_tray_icon_event(|tray, event| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = event
                    {
                        show_main_window(tray.app_handle());
                    }
                })
                .build(app)?;
            // Guardar el handle para poder cambiar el icono segun mute/ensordecido.
            *app.state::<TrayState>().0.lock().unwrap() = Some(tray);
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error al iniciar DSlite");
}
