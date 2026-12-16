// DSlite (escritorio): una ventana que carga el front compilado.
// Cerrar la ventana NO sale de la app: queda en segundo plano en la bandeja
// del sistema (como Discord), con la voz y las notificaciones funcionando.
// Desde el ícono de la bandeja: Abrir DSlite / Salir. El updater de Tauri
// (chequeo de nuevas versiones al abrir) y el reinicio post-actualización
// se registran acá; el resto de la lógica vive en la web (web/src).
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use tauri::{
    image::Image,
    menu::{Menu, MenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Manager, WindowEvent,
};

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

            // Icono en la bandeja del sistema con menú Abrir / Salir.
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
