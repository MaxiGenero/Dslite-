// Discord-Lite (escritorio): una ventana que carga el front compilado.
// El audio/logica vive en la web (web/src); aca solo registramos el updater
// (chequeo de nuevas versiones al abrir) y el reinicio post-actualizacion.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .run(tauri::generate_context!())
        .expect("error al iniciar Discord-Lite");
}
