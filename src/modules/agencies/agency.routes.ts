import type { FastifyInstance } from "fastify";
import type { ZodTypeProvider } from "fastify-type-provider-zod";
import {
  bankAccountParamsSchema,
  cancelSubscriptionBodySchema,
  createBankAccountBodySchema,
  updateAgencyBodySchema,
  updateBankAccountBodySchema,
  updateBrandingBodySchema,
  updatePoliciesBodySchema,
} from "./agency.schema.js";
import { Agency } from "./agency.service.js";
import { AgencyBankAccountService } from "./agency-bank-account.service.js";
import { AgencyBrandingService } from "./agency-branding.service.js";
import { AgencySubscriptionService } from "./agency-subscription.service.js";
import {
  ensureUploadDirs,
  hasFileSignature,
  removeAbsoluteFile,
  toPublicUploadPath,
  writeUpload,
  type FileKind,
} from "../../shared/storage/uploads.js";
import { BusinessRuleError } from "../../shared/errors/domain-errors.js";
import { getErrorCode } from "../../shared/utils/db-error.util.js";

/** Logotipo: PNG o JPEG (jsPDF no puede insertar SVG en el comprobante), máximo 2 MB. */
const LOGO_MIME_EXTENSIONS: Record<string, FileKind> = { "image/png": "png", "image/jpeg": "jpg" };
const LOGO_MAX_BYTES = 2 * 1024 * 1024;
const LOGO_TOO_LARGE = "El logotipo no debe pesar más de 2 MB";
const LOGO_INVALID = "El logotipo debe ser una imagen PNG o JPG";

/**
 * Agencia de la sesión. Prefijo: /api/agencies. El `agencyId` SIEMPRE sale de `request.user`.
 *
 * `POST /` (crear agencia) se eliminó el 2026-11-15 (auditoría): no tenía consumidores (las agencias
 * se crean por CLI, `npm run tenant:create`) y cualquier usuario autenticado podía crear agencias con
 * `subscriptionStatus: "active"`.
 */
export async function agencyRoute(app: FastifyInstance) {
  const server = app.withTypeProvider<ZodTypeProvider>();
  ensureUploadDirs();

  server.get("/", { onRequest: [app.authenticate] }, async (request, reply) => {
    const agency = await Agency.findAgencyById(request.user.agencyId);
    if (!agency) return reply.status(404).send({ error: "Agencia no encontrada" });
    return reply.status(200).send({ data: agency });
  });

  server.patch(
    "/",
    { onRequest: [app.authenticate], schema: { body: updateAgencyBodySchema } },
    async (request, reply) => {
      const agency = await Agency.updateAgency(
        request.user.agencyId,
        request.body,
        request.user.id,
      );
      return reply.status(200).send({ data: agency });
    },
  );

  /**
   * Suscripción (Configuración → Suscripción): estado, consumo de la prueba, métricas de uso y
   * canales de pago de TripAgent (`SUBSCRIPTION_*`; `null` si no están configurados). Solo lectura:
   * ningún PATCH de la agencia modifica `subscriptionStatus` ni `trialEndsAt`.
   */
  server.get("/subscription", { onRequest: [app.authenticate] }, async (request, reply) => {
    const subscription = await AgencySubscriptionService.getSubscription(request.user.agencyId);
    if (!subscription) return reply.status(404).send({ error: "Agencia no encontrada" });
    return reply.status(200).send({ data: subscription });
  });

  // Baja y reactivación de la suscripción (2026-11-23): solo el administrador de la agencia. No hay
  // correo: el aviso a TripAgent (para no enviar el recordatorio de cobro por transferencia) es un
  // log estructurado de alerta (`event`).
  const ONLY_ADMIN_MESSAGE = "Solo el administrador de la agencia puede cambiar la suscripción.";

  server.post(
    "/subscription/cancel",
    { onRequest: [app.authenticate], schema: { body: cancelSubscriptionBodySchema } },
    async (request, reply) => {
      if (request.user.role !== "ADMIN") {
        return reply.status(403).send({ error: ONLY_ADMIN_MESSAGE });
      }
      const result = await AgencySubscriptionService.cancelSubscription(
        request.user.agencyId,
        request.body,
      );
      request.log.warn(
        {
          event: "subscription.cancel_scheduled",
          agencyId: request.user.agencyId,
          agencyName: result.agencyName,
          currentPeriodEndsAt: result.currentPeriodEndsAt,
          reason: result.reason,
          comment: result.comment,
          requestedByUserId: request.user.id,
        },
        "Suscripción con baja programada: no enviar el recordatorio de cobro del siguiente mes",
      );
      return reply.status(200).send({
        data: {
          status: result.status,
          currentPeriodEndsAt: result.currentPeriodEndsAt,
          canceledAt: result.canceledAt,
          reason: result.reason,
          comment: result.comment,
        },
      });
    },
  );

  server.post(
    "/subscription/reactivate",
    { onRequest: [app.authenticate] },
    async (request, reply) => {
      if (request.user.role !== "ADMIN") {
        return reply.status(403).send({ error: ONLY_ADMIN_MESSAGE });
      }
      const result = await AgencySubscriptionService.reactivateSubscription(request.user.agencyId);
      request.log.warn(
        {
          event: "subscription.reactivated",
          agencyId: request.user.agencyId,
          agencyName: result.agencyName,
          currentPeriodEndsAt: result.currentPeriodEndsAt,
          requestedByUserId: request.user.id,
        },
        "Suscripción reactivada: volver a enviar el recordatorio de cobro",
      );
      return reply.status(200).send({
        data: { status: result.status, currentPeriodEndsAt: result.currentPeriodEndsAt },
      });
    },
  );

  // Cuentas bancarias para transferencias (hasta AGENCY_BANK_ACCOUNTS_MAX por agencia). Cada una
  // responde { id, bankName, accountHolder, clabeNumber, cardNumber, position }.
  server.get("/bank-accounts", { onRequest: [app.authenticate] }, async (request, reply) => {
    const accounts = await AgencyBankAccountService.listAccounts(request.user.agencyId);
    return reply.status(200).send({ data: accounts });
  });

  server.post(
    "/bank-accounts",
    { onRequest: [app.authenticate], schema: { body: createBankAccountBodySchema } },
    async (request, reply) => {
      const account = await AgencyBankAccountService.createAccount(
        request.user.agencyId,
        request.user.id,
        request.body,
      );
      return reply.status(201).send({ data: account });
    },
  );

  server.patch(
    "/bank-accounts/:id",
    {
      onRequest: [app.authenticate],
      schema: { params: bankAccountParamsSchema, body: updateBankAccountBodySchema },
    },
    async (request, reply) => {
      const account = await AgencyBankAccountService.updateAccount(
        request.user.agencyId,
        request.user.id,
        request.params.id,
        request.body,
      );
      return reply.status(200).send({ data: account });
    },
  );

  server.delete(
    "/bank-accounts/:id",
    { onRequest: [app.authenticate], schema: { params: bankAccountParamsSchema } },
    async (request, reply) => {
      const deleted = await AgencyBankAccountService.deleteAccount(
        request.user.agencyId,
        request.params.id,
      );
      return reply.status(200).send({ data: { id: deleted.id } });
    },
  );

  // Políticas generales de la agencia (se leen con GET /agencies; se imprimen en el PDF).
  server.patch(
    "/policies",
    { onRequest: [app.authenticate], schema: { body: updatePoliciesBodySchema } },
    async (request, reply) => {
      const updated = await Agency.updatePolicies(
        request.user.agencyId,
        request.body.policies,
        request.user.id,
      );
      if (!updated) return reply.status(404).send({ error: "Agencia no encontrada" });
      return reply.status(200).send({ data: { policies: updated.policies ?? null } });
    },
  );

  // Identidad visual (colores de agency_branding + logotipo físico en agencies.logoPath).
  server.get("/branding", { onRequest: [app.authenticate] }, async (request, reply) => {
    const branding = await AgencyBrandingService.getBranding(request.user.agencyId);
    if (!branding) return reply.status(404).send({ error: "Agencia no encontrada" });
    return reply.status(200).send({ data: branding });
  });

  server.patch(
    "/branding",
    { onRequest: [app.authenticate], schema: { body: updateBrandingBodySchema } },
    async (request, reply) => {
      try {
        const branding = await AgencyBrandingService.updateColors(
          request.user.agencyId,
          request.user.id,
          request.body,
        );
        if (!branding) return reply.status(404).send({ error: "Agencia no encontrada" });
        return reply.status(200).send({ data: branding });
      } catch (error) {
        if (getErrorCode(error) === "23503") {
          return reply.status(404).send({ error: "Agencia no encontrada" });
        }
        throw error;
      }
    },
  );

  /**
   * Logotipo (multipart, campo `file`). Se valida el mimetype declarado Y la firma real del archivo
   * (PNG/JPEG); se escribe el archivo, se actualiza la base y después se borra el anterior. Si algo
   * falla, el archivo nuevo no queda huérfano.
   */
  server.post("/logo", { onRequest: [app.authenticate] }, async (request, reply) => {
    const { agencyId } = request.user;
    let savedPath: string | null = null;
    try {
      const file = await request.file({ limits: { fileSize: LOGO_MAX_BYTES } });
      if (!file) return reply.status(400).send({ error: "No se adjuntó ningún archivo" });

      const kind = LOGO_MIME_EXTENSIONS[file.mimetype];
      if (!kind) {
        file.file.resume();
        return reply.status(400).send({ error: LOGO_INVALID });
      }

      const fileName = `agency-${agencyId}-${Date.now()}.${kind}`;
      savedPath = await writeUpload("logos", fileName, file.file);

      // Con el archivo ya en disco, el rechazo se lanza (no `reply.send`): así el `finally` lo borra
      // ANTES de que salga la respuesta. Con `send` el 400 se enviaba primero y el archivo seguía en
      // disco unos instantes (pruebas intermitentes que cuentan archivos).
      if (file.file.truncated) throw new BusinessRuleError(LOGO_TOO_LARGE);
      if (!(await hasFileSignature(savedPath, kind))) throw new BusinessRuleError(LOGO_INVALID);

      const { previousLogoPath } = await AgencyBrandingService.setLogoPath(
        agencyId,
        toPublicUploadPath("logos", fileName),
        request.user.id,
      );
      savedPath = null; // La base ya apunta al archivo nuevo: no se borra.
      await AgencyBrandingService.removeLogoFile(previousLogoPath);

      const branding = await AgencyBrandingService.getBranding(agencyId);
      return reply.status(200).send({ data: branding });
    } catch (error) {
      if (getErrorCode(error) === "FST_REQ_FILE_TOO_LARGE") {
        throw new BusinessRuleError(LOGO_TOO_LARGE);
      }
      throw error;
    } finally {
      await removeAbsoluteFile(savedPath);
    }
  });

  server.delete("/logo", { onRequest: [app.authenticate] }, async (request, reply) => {
    const { agencyId } = request.user;
    const { previousLogoPath } = await AgencyBrandingService.setLogoPath(
      agencyId,
      null,
      request.user.id,
    );
    await AgencyBrandingService.removeLogoFile(previousLogoPath);
    const branding = await AgencyBrandingService.getBranding(agencyId);
    return reply.status(200).send({ data: branding });
  });
}
