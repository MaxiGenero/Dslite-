// Envío del link de restablecimiento de contraseña.
//
// Con SMTP configurado (SMTP_HOST/PORT/USER/PASS + MAIL_FROM) manda el mail
// de verdad. Sin SMTP (desarrollo local o servidor recién desplegado) el mail
// queda en un archivo del outbox local (data/dev-outbox/) y el link se loguea
// fuera de producción: la cuenta no puede resetear hasta configurar el SMTP,
// pero nada se rompe ni se filtran tokens por la API.
//
// Ejemplos de proveedores gratuitos: Gmail con contraseña de aplicación
// (smtp.gmail.com:587, usuario = tu gmail), Resend (smtp.resend.com:465,
// usuario "resend", contraseña = API key) o Brevo (smtp-relay.brevo.com:587).
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import nodemailer from "nodemailer";

let transporterCache;
function getTransporter() {
  if (transporterCache !== undefined) return transporterCache;
  if (!process.env.SMTP_HOST) {
    transporterCache = null;
    return null;
  }
  const port = Number(process.env.SMTP_PORT || 587);
  transporterCache = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port,
    secure: process.env.SMTP_SECURE === "true" || port === 465,
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
  });
  return transporterCache;
}

export async function sendPasswordResetEmail({ to, username, link }) {
  const from = process.env.MAIL_FROM || "DSlite <no-reply@dslite.app>";
  const subject = "Restablecé tu contraseña de DSlite";
  const text = [
    `Hola, ${username}:`,
    "",
    `Pediste restablecer tu contraseña de DSlite. Entrá a este link (vence en 1 hora, un solo uso):`,
    link,
    "",
    "Si no fuiste vos, ignorá este mail: nadie puede cambiar tu clave sin este link.",
  ].join("\n");
  const html = `<p>Hola, <strong>${username}</strong>:</p>
<p>Pediste restablecer tu contraseña de DSlite. Tocá el botón (vence en 1 hora, un solo uso):</p>
<p><a href="${link}" style="display:inline-block;padding:10px 18px;background:#2563eb;color:#fff;border-radius:6px;text-decoration:none">Restablecer contraseña</a></p>
<p>Si el botón no funciona, copiá este link en tu navegador:<br>${link}</p>
<p>Si no fuiste vos, ignorá este mail.</p>`;

  const transporter = getTransporter();
  if (transporter) {
    await transporter.sendMail({ from, to, subject, text, html });
    return { delivered: true };
  }

  const dbDir = path.dirname(process.env.DATABASE_PATH || "data/app.db");
  const outboxDir = path.join(dbDir, "dev-outbox");
  mkdirSync(outboxDir, { recursive: true });
  const file = path.join(outboxDir, `${Date.now()}.eml`);
  writeFileSync(file, `To: ${to}\nFrom: ${from}\nSubject: ${subject}\n\n${text}\n`);
  if (process.env.NODE_ENV !== "production") {
    console.log(`[mail] Sin SMTP configurado: email guardado en ${file}`);
    console.log(`[mail] Link de restablecimiento: ${link}`);
  } else {
    console.warn(`[mail] SMTP no configurado: email de reset guardado en ${file} (configurá SMTP_* para enviar mails reales)`);
  }
  return { delivered: false };
}
