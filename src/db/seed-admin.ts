import { db } from "../db/index.js";
import { agencies, agencyUsers } from "../db/schema.js";
import bcrypt from "bcryptjs";
import { parseArgs } from "node:util";
import { newPasswordSchema } from "../shared/schemas/password.schema.js";
import { isPhoneCountry, normalizePhone } from "../shared/utils/phone.util.js";

/**
 * 🚀 Script CLI de Aprovisionamiento de Agencia (Tenant)
 *
 * Uso:
 * npm run tenant:create -- \
 *   --name="Bruji Tours" \
 *   --email="contacto@brujitours.com" \
 *   --phone="2281234567" --phoneCountry="MX" \
 *   --adminName="Jackie Admin" \
 *   --adminPassword="mi viaje a oaxaca"
 *
 * El logotipo no se pasa aquí: la agencia lo sube como archivo desde Configuración
 * (POST /api/agencies/logo → agencies.logoPath).
 */
async function provisionTenant() {
  console.log("🌱 Iniciando aprovisionamiento del Tenant...");

  // 1. Parseo estricto de argumentos de linea de comandos
  const { values } = parseArgs({
    options: {
      name: { type: "string", short: "n" },
      email: { type: "string", short: "e" },
      phone: { type: "string", short: "t" },
      phoneCountry: { type: "string" },
      adminName: { type: "string", short: "u" },
      adminPassword: { type: "string", short: "p" },
    },
    strict: true,
  });

  const agencyName = values.name;
  const agencyEmail = values.email;
  const agencyPhone = values.phone;
  const adminName = values.adminName || `${agencyName} Admin`;
  const adminPasswordInput = values.adminPassword;

  // 2. Validación de presencia de parámetros obligatorios
  if (!agencyName || !agencyEmail || !adminPasswordInput) {
    console.error(
      "❌ Error: Faltan argumentos obligatorios.\n\n" +
        "Parámetros requeridos:\n" +
        '  --name="Nombre Agencia"\n' +
        '  --email="email@agencia.com"\n' +
        '  --adminPassword="contraseña de 8 a 72 caracteres, no obvia"\n\n' +
        "Parámetros opcionales:\n" +
        '  --phone="2281234567" (número nacional, o "+12125551234" junto con --phoneCountry="US")\n' +
        '  --phoneCountry="MX" (país del teléfono, ISO alfa-2; por defecto MX)\n' +
        '  --adminName="Nombre Administrador"\n',
    );
    process.exit(1);
  }

  // Misma política que /registro y el cambio de contraseña: recortada, 8–72 y no trivial.
  const passwordCheck = newPasswordSchema.safeParse(adminPasswordInput);
  if (!passwordCheck.success) {
    console.error(
      `❌ Error: --adminPassword no es válida. ${passwordCheck.error.issues[0]?.message}`,
    );
    process.exit(1);
  }
  const adminPassword = passwordCheck.data;

  // Teléfono internacional (2026-11-16): se guarda en E.164 con su país.
  const phoneCountry = (values.phoneCountry ?? "MX").toUpperCase();
  if (!isPhoneCountry(phoneCountry)) {
    console.error(`❌ Error: --phoneCountry="${values.phoneCountry}" no es un país válido.`);
    process.exit(1);
  }
  const phoneE164 = agencyPhone ? normalizePhone(agencyPhone, phoneCountry) : null;
  if (agencyPhone && !phoneE164) {
    console.error(
      `❌ Error: --phone="${agencyPhone}" no es un teléfono válido para ${phoneCountry}.`,
    );
    process.exit(1);
  }

  try {
    // 3. Transacción ACID Única
    await db.transaction(async (tx) => {
      // --- A. INSERCIÓN DE AGENCIA ---
      const agencyRows = await tx
        .insert(agencies)
        .values({
          name: agencyName,
          email: agencyEmail.toLowerCase().trim(),
          phone: phoneE164,
          phoneCountry: phoneE164 ? phoneCountry : null,
          subscriptionStatus: "trialing",
          isActive: true,
        })
        .returning({ id: agencies.id, name: agencies.name });

      const newAgency = agencyRows[0];
      if (!newAgency) {
        throw new Error("Fallo al insertar el registro de la agencia en PostgreSQL.");
      }

      // La tabla `agencies` no tiene slug: el script calculaba uno y lo imprimía como `undefined`.
      console.log(`✅ Agencia creada: ${newAgency.name} (ID: ${newAgency.id})`);

      // --- B. INSERCIÓN DE USUARIO ADMINISTRADOR ---
      const salt = await bcrypt.genSalt(12);
      const passwordHash = await bcrypt.hash(adminPassword, salt);

      const userRows = await tx
        .insert(agencyUsers)
        .values({
          agencyId: newAgency.id,
          email: agencyEmail.toLowerCase().trim(),
          passwordHash,
          fullName: adminName,
          role: "ADMIN",
          isActive: true,
        })
        .returning({ id: agencyUsers.id, email: agencyUsers.email });

      const newUser = userRows[0];
      if (!newUser) {
        throw new Error("Fallo al crear el usuario administrador inicial.");
      }

      console.log(`✅ Usuario Admin asociado: ${newUser.email}`);

      // Vehículos: no se clonan presets. El catálogo global (`vehicle_templates`) está disponible
      // para todas las agencias y la unidad de la agencia se crea al asignarla a su primer tour.
    });

    console.log("\n🚀 Tenant aprovisionado y listo para operar exitosamente.");
  } catch (error) {
    console.error(
      "\n❌ Error durante el aprovisionamiento. Transacción revertida (Rollback):",
      error,
    );
    process.exit(1);
  } finally {
    process.exit(0);
  }
}

provisionTenant();
