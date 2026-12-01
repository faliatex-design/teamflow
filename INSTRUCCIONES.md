# TeamFlow — puesta en marcha segura

> **Estado (1 de diciembre de 2026):** los pasos 1 a 5 ya están hechos: Supabase configurado, usuarios creados con sus roles y variables cargadas en Vercel. Falta el **paso 6** (subir el código a GitHub) y el **paso 7** (probar).

Seguí estos pasos en orden. Lleva unos 20 minutos y se hace una sola vez.

## 1. Despertar el proyecto de Supabase
Si TeamFlow estuvo sin uso varias semanas, lo más probable es que Supabase haya pausado el proyecto (el plan gratuito pausa los proyectos con poca actividad durante 7 días).
- Entrá a supabase.com → tu proyecto. Si dice **Paused**, tocá **Restore project** y esperá a que termine.

## 2. Crear la base segura
- Supabase → **SQL Editor** → **New query**.
- Pegá todo el contenido de `supabase/schema.sql` y tocá **Run**.
- Las tablas viejas no se borran: quedan renombradas como `legacy_*` y bloqueadas. Cuando confirmes que no sirven, las podés borrar desde el Table Editor.

## 3. Cerrar el registro público (muy importante)
- Supabase → **Authentication** → **Sign In / Providers** → **Email**.
  - Desactivá **Allow new users to sign up**. Así nadie puede crearse una cuenta solo: los usuarios los creás vos.
  - Si aparece la opción de largo mínimo de contraseña, poné **10**.
- Supabase → **Authentication** → **URL Configuration**.
  - **Site URL**: la dirección de TeamFlow en Vercel (por ejemplo `https://teamflow-nista.vercel.app`).
  - En **Redirect URLs**, agregá esa misma dirección. Es necesario para que funcione "¿Olvidaste tu contraseña?".

## 4. Crear los usuarios del equipo
- Supabase → **Authentication** → **Users** → **Add user** → **Create new user**.
- Email y una contraseña provisoria, con **Auto Confirm User** tildado.
- Repetir para cada persona. Cada uno después la cambia desde TeamFlow: **Cambiar contraseña**, abajo a la izquierda.

Hacete administrador. En el **SQL Editor** corré (con tu email):

```sql
update public.profiles set role = 'admin' where email = 'franco@nistaestudio.com';
```

El resto se gestiona desde **TeamFlow → Ajustes**: nombre, color, rol y qué clientes ve cada uno.

| Rol | Qué puede hacer |
|---|---|
| **Admin** | Todo. Es el único que entra a Ajustes: usuarios, permisos, links públicos y backups. |
| **Partner** | Ve todos los clientes y puede crearlos y borrarlos. No entra a Ajustes. |
| **Miembro** | Ve solo los clientes que le asignes (o todos, si no le asignás ninguno). No crea ni borra clientes. |

**Contraseñas olvidadas:** Supabase solo manda emails a quienes forman parte del equipo del proyecto en Supabase, salvo que se configure un servidor de email propio. Por eso, en TeamFlow el link "¿Olvidaste tu contraseña?" le dice a la persona que hable con un admin. Para asignarle una contraseña nueva, corré esto en el SQL Editor (cambiando el email y la contraseña provisoria), y pasásela por un canal privado:

```sql
update auth.users
set encrypted_password = extensions.crypt('ContraseñaProvisoria123', extensions.gen_salt('bf'))
where email = 'persona@gmail.com';
```

Después la persona la cambia desde **Cambiar contraseña**. Si más adelante configurás email propio (Brevo o Resend, con el dominio de Nista), en `App.jsx` cambiá `ALLOW_EMAIL_RESET` a `true` y la recuperación por email empieza a funcionar.

## 5. Configurar Vercel
- Vercel → tu proyecto → **Settings** → **Environment Variables**. Cargá las dos variables:
  - `VITE_SUPABASE_URL` → la URL del proyecto (Supabase → Project Settings → API).
  - `VITE_SUPABASE_ANON_KEY` → la clave **anon** o **publishable**, del mismo lugar. **Nunca** uses la `service_role` ni la `secret`.

## 6. Subir el código a GitHub
Reemplazá o agregá estos archivos en el repositorio:

| Archivo | Qué es |
|---|---|
| `src/App.jsx` | La app completa, con el rediseño |
| `src/RichText.jsx` | **Nuevo:** el editor de notas estilo Notion (se carga solo cuando hace falta) |
| `package.json` y `package-lock.json` | Agregan Supabase y el editor |
| `vercel.json` | Agrega cabeceras de seguridad |
| `.gitignore` y `.env.example` | Evitan subir claves por error |
| `supabase/schema.sql` | Para tenerlo guardado (ya está aplicado en Supabase) |

`main.jsx`, `index.html` y `favicon.svg` no cambian.

> En Mac, los archivos que empiezan con punto (`.gitignore`, `.env.example`) están ocultos en Finder. Para verlos, apretá Cmd + Shift + . (punto).

Al subirlos, Vercel vuelve a publicar solo. Si cargaste las variables después, hacé **Redeploy**.

## 7. Probar
1. Entrá con tu usuario: tenés que ver **Ajustes**.
2. Creá un cliente y una tarea.
3. Entrá con un miembro al que le asignaste solo ese cliente: no tiene que ver los demás, ni el botón "Nuevo cliente".
4. En Ajustes, generá un link público y abrilo en una ventana de incógnito: tiene que mostrar solo ese cliente.
5. Probá "¿Olvidaste tu contraseña?" con tu email.

## 8. Rutina de backups
- Una vez por semana: **Ajustes → Descargar backup** y guardalo en Drive.
- El plan gratuito de Supabase no te da acceso a backups y pausa el proyecto por inactividad. Si TeamFlow pasa a ser clave para el estudio, conviene el plan **Pro**: no se pausa y tiene backups diarios.

---

### Qué cambió en seguridad
- **Login real con Supabase Auth.** Las contraseñas ya no están en el código ni se muestran en pantalla. Se guardan cifradas en Supabase.
- **La base está cerrada.** Sin sesión iniciada no se puede leer ni borrar nada, aunque alguien tenga la clave pública.
- **Los permisos se aplican en la base, no solo en pantalla.** Un miembro recibe solo los clientes que tiene asignados, con sus tareas, reuniones, páginas y actividad. Solo un admin puede crear o borrar clientes, cambiar roles o generar links públicos.
- **Link público.** Muestra solo nombre, tareas activas y contenido de ese cliente. Usa un código de 64 caracteres imposible de adivinar, y se puede revocar.
- **Guardado seguro.** Si la base no responde, TeamFlow no carga ni escribe nada. Solo se guardan los cambios reales. Ningún error puede vaciar una tabla.
- **Registro de cambios.** Cada fila guarda quién la modificó y cuándo. La actividad no se puede editar ni falsificar.
