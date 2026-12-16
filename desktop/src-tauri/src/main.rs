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
        .invoke_handler(tauri::generate_handler![set_hotkeys, set_tray_state])
        .setup(|app| {
            // Que el mezclador de volumen nos nombre "DSlite" (no WebView2).
            start_mixer_naming_thread();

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
