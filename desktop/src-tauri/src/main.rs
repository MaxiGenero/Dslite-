// DSlite (escritorio): una ventana que carga el front compilado.
// Cerrar la ventana NO sale de la app: queda en segundo plano en la bandeja
// del sistema (como Discord), con la voz y las notificaciones funcionando.
// Desde el ícono de la bandeja: Abrir DSlite / Salir.
// Los atajos de teclado (mute / push-to-talk / yell) se registran a nivel
// sistema operativo (global-shortcut), así que funcionan con la ventana
// oculta o minimizada; el front los configura con `set_hotkeys`.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    collections::HashMap,
    str::FromStr,
    sync::Mutex,
};

use tauri::{
    image::Image,
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, Manager, State, WindowEvent,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, Shortcut, ShortcutState};

/// Mapa de atajo -> accion ("mute" | "ptt" | "yell-toggle" | "yell-ptt"),
/// registrado desde el front segun la configuracion del usuario.
struct HotkeyMap(Mutex<HashMap<Shortcut, String>>);

#[tauri::command]
fn set_hotkeys(
    app: tauri::AppHandle,
    state: State<'_, HotkeyMap>,
    mute_key: Option<String>,
    ptt_key: Option<String>,
    yell_toggle_key: Option<String>,
    yell_ptt_key: Option<String>,
) -> Result<(), String> {
    let mut map: HashMap<Shortcut, String> = HashMap::new();
    let pairs = [
        ("mute", mute_key),
        ("ptt", ptt_key),
        ("yell-toggle", yell_toggle_key),
        ("yell-ptt", yell_ptt_key),
    ];
    for (id, combo) in pairs {
        if let Some(c) = combo {
            if !c.is_empty() {
                let shortcut = Shortcut::from_str(&c).map_err(|e| e.to_string())?;
                map.insert(shortcut, id.to_string());
            }
        }
    }
    let global = app.global_shortcut();
    global.unregister_all().map_err(|e| e.to_string())?;
    for shortcut in map.keys() {
        global.register(*shortcut).map_err(|e| e.to_string())?;
    }
    *state.0.lock().unwrap() = map;
    Ok(())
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
        .invoke_handler(tauri::generate_handler![set_hotkeys])
        .setup(|app| {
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
            TrayIconBuilder::with_id("main-tray")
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
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error al iniciar DSlite");
}
