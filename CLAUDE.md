# tripagent-api — Reglas y patrones del backend

> Contexto global (producto, contrato front-back, reglas de negocio numeradas, deuda) en `../CLAUDE.md`. Repo Git independiente: no hagas commit, push ni pull sin que el usuario lo pida.
> Este archivo contiene **solo reglas vigentes**. El historial (qué se corrigió, cuándo y por qué, y la cobertura de pruebas detallada) está en `docs/historial-claude-api.md` y en `../reporte-mvp.md`: consúltalos solo si necesitas el motivo de una regla.

## Stack

Node + TypeScript ^5.7 ESM (`NodeNext`, `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `verbatimModuleSyntax`) · Fastify 5 · fastify-type-provider-zod + Zod 4 · Drizzle ORM 0.45 / drizzle-kit 0.31 · postgres.js hacia Neon (`ssl: "require"`) · @fastify/jwt + cookie, cors, multipart, static, rate-limit (en memoria) · bcryptjs (costo 12) · tsx · `libphonenumber-js` 1.13.15 exacta (misma que el front).

No agregues dependencias sin justificarlo; fija versiones con al menos dos semanas de antigüedad.

## Scripts y entorno

```
npm run dev | build (tsc) | start | test (node:test + tsx) | format / format:check
npx eslint .                    # no hay script de lint
npx drizzle-kit check           # valida migraciones sin conexión
npm run db:generate             # SQL en ./drizzle desde schema.ts
npm run db:migrate              # escribe en Neon: solo con autorización (nunca db:push)
npm run tenant:create -- --name= --email= --adminPassword= [--phone= --phoneCountry=MX --adminName=]
npm run vehicle-templates:sync  # escribe en Neon
npm run subscription:activate -- --agencyId=<uuid> [--months=1] [--dryRun]  # pago SPEI manual; escribe en Neon salvo --dryRun
```

Validación mínima tras cualquier cambio: `npm test`, `npm run build`, `npx eslint .` y `npm run format:check`, todos sin errores **ni warnings**.

Variables (`.env`, plantilla `.env.example`): `DATABASE_URL` (obligatoria), `PORT` (3001), `DB_POOL_MAX` (10, por instancia), `JWT_SECRET` y `COOKIE_SECRET` (obligatorias, ≥ 32 y distintas; si no, `SecurityConfigError`), `CORS_ORIGINS` (obligatoria en producción), `TRUST_PROXY`, `INTERNAL_PROXY_SECRET` (IP del visitante desde el servidor de Next), `SUBSCRIPTION_*` (canales de pago de TripAgent; si faltan → `null`), `NODE_ENV=production` (cookie `Secure` + HSTS).

## Estructura

```
src/
├── app.ts            # buildApp(): plugins, authenticate, CORS, errores, módulos
├── server.ts         # arranque + apagado ordenado
├── db/               # index.ts (db), schema.ts ★ (tablas, enums, relaciones), migrate.ts, CLIs, catalog/vehicle-templates.catalog.ts
├── shared/
│   ├── constants/domain.constants.ts   # enums del contrato que NO son de BD (PASSENGER_ROLE, TOUR_TEMPORAL_STATUS, CONFLICT_CODES…)
│   ├── errors/domain-errors.ts         # NotFoundError 404, BusinessRuleError 400, ConflictError / CapacityExceededError 409
│   ├── schemas/                        # policies.schema.ts, phone.schema.ts
│   ├── security/                       # security.config, rate-limits (RATE_LIMITS), client-ip, error-message (GENERIC_ERROR_MESSAGE)
│   ├── storage/uploads.ts              # ★ única implementación de archivos
│   └── utils/                          # reglas puras (ver "Utilidades obligatorias")
└── modules/<dominio>/{<dominio>.routes.ts, .schema.ts, .service.ts}   # bookings usa singular (booking.*)
drizzle/              # migraciones 0000…0053 (todas aplicadas en Neon); meta/ generado, no editar
public/uploads/{brochures,logos}/   # archivos subidos (en .gitignore)
test/                 # fuera de src/ (tsc no las compila)
```

## Arquitectura

- **Capas:** route → service (clase con métodos estáticos) → `db`. Sin repositorios, controladores en clase ni inyección de dependencias (decisión vigente: no introducir Clean/Hexagonal/DDD sin un problema real).
- **Petición:** `onRequest` (`app.authenticate`) → validación Zod (`schema: { params, querystring, body }`) → `preHandler` (rate limit con body) → handler → servicio → respuesta. No se usan schemas de `response`.
- **Rutas sin `try/catch`:** el `app.setErrorHandler` traduce los errores de dominio a `{ error }` (y `code` / `availableSeats` si existen) y convierte cualquier otro error en 500 con `GENERIC_ERROR_MESSAGE` (falla cerrado: nunca SQL ni el texto interno). Solo se atrapa lo propio de la ruta (`23505`/`23503` → 409, `FST_REQ_FILE_TOO_LARGE` → 400) y se relanza el resto. El código se lee **siempre** con `getErrorCode(error)` (`shared/utils/db-error.util.ts`): Drizzle 0.45 envuelve el error de Postgres en `DrizzleQueryError` y el código viaja en `error.cause`; leer `error.code` directo lo convierte en 500. Excepción: `GET /magic-tokens/:token/validate` responde su propio formato `{ isValid, error: { code } }`.
- **400 de validación Zod:** `{ statusCode, code: "FST_ERR_VALIDATION", error: "Bad Request", message, issues: [{ path, message }] }`; lo arma `setErrorHandler` con `buildValidationIssues` (`shared/utils/validation-issues.util.ts`): `path` relativo al cuerpo, índices numéricos, un issue por campo, sin el valor recibido. En `POST /bookings/public/register` `message` es el del primer issue. Todo campo de ese body lleva mensaje en español (`error:` de Zod, `phoneSchemaWith(requiredMessage)` para teléfonos), nunca el texto por defecto de Zod.
- **Errores:** el servicio lanza el error tipado con mensaje en español. `throw new Error()` = fallo interno (500). **Nunca** compares el texto de un mensaje para decidir el código; los 409 que el cliente distingue llevan `code` de `CONFLICT_CODES`.
- **Respuestas** (no uniformes; el front desenvuelve `.data`): `{ data }`, `{ success, data }`, `{ data, pagination }` u objeto directo. Si cambias una forma, revisa el interceptor del front (sección C de `../CLAUDE.md`).
- **Imports** relativos con extensión `.js`. Prettier 100 columnas, comillas dobles. Comentarios y mensajes en español.

## Autenticación y seguridad

- `app.authenticate`: JWT de la cookie `token` (1 día) → 401; usuario activo de la agencia del token, agencia activa sin `deletedAt` y `sessionVersion` del token igual a `agency_users.session_version` (`isSessionActive(userId, agencyId, sessionVersion)`, una sola consulta) → 401 `INACTIVE_USER_MESSAGE`; un token sin `sessionVersion` numérico → 401 sin consultar; mutación (no GET/HEAD/OPTIONS) con la agencia en Modo Solo Lectura (`isAgencyReadOnly`) → **402** `SUBSCRIPTION_READ_ONLY`, salvo `READ_ONLY_ALLOWED_ROUTES` en `app.ts` (cambio de contraseña y marcar notificaciones). Una ruta nueva que escribe hereda el candado si usa `authenticate`.
- `request.user = { id, agencyId, role, sessionVersion }`. El `agencyId` sale **solo** de aquí. Los roles no se comprueban (deuda aceptada, G de `../CLAUDE.md`).
- **Rutas públicas:** declaran `config: { rateLimit: RATE_LIMITS.<x> }` (las de lectura armadas en Next usan `getClientIp`), devuelven proyecciones con lista blanca (agencia: solo `name`, `phone`, `logoPath`, `address`; nunca datos bancarios salvo el Magic Link) y, si escriben en nombre de una agencia, revisan `isAgencyReadOnly` en el servicio (como la pre-reserva).
- **Sesión revocable por versión** (migración `0048`, `agency_users.session_version`, default 1): login y registro firman `{ id, agencyId, role, sessionVersion }`. `POST /auth/change-password` incrementa la versión en el mismo UPDATE (`.returning()`) y vuelve a poner la cookie con un JWT nuevo (opciones de `SESSION_COOKIE_OPTIONS`), así la sesión actual sigue y las demás mueren. `POST /auth/logout` no usa `authenticate`: si la cookie trae un JWT válido incrementa la versión (filtrado por id, agencia y la versión del token, así un logout repetido no suma dos veces; funciona con la agencia en Solo Lectura o inactiva); sin cookie o con token inválido o vencido responde 200 igual, y un fallo de BD se registra sin token y tampoco tumba el logout.
- **Contraseñas** (`shared/schemas/password.schema.ts`, espejo en el front): `passwordSchema` recorta antes de validar y exige 8 caracteres mínimo y 72 **bytes** UTF-8 máximo (límite de bcrypt); lo usan el login y `currentPassword`. `newPasswordSchema` (registro de agencia, `newPassword` y `npm run tenant:create`) añade `isTrivialPassword` (`shared/utils/password-strength.util.ts`: lista fija, un carácter repetido o secuencia consecutiva de 8+). La API guarda y compara el valor recortado. Los `issues` del 400 no repiten el valor y ningún log escribe el body.
- Login: correo `trim().toLowerCase()` antes de validar; correo inexistente compara contra un hash de relleno (mismo tiempo y mensaje "Credenciales inválidas").
- Hook `onSend`: `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, HSTS en producción. CORS con `resolveCorsOrigin()` y credenciales. El logger oculta tokens y `?phone=` (`redactSensitiveUrl`).
- `buildApp({ isSessionActive, isAgencyReadOnly })` permite sustituir ambas verificaciones en pruebas (`isSessionActive` recibe también `sessionVersion`; `sessionCookie(app, agencyId, userId, sessionVersion = 1)`).
- **Titular del Magic Link** (`shared/security/holder-access-token.ts`): `validate` en `PENDING_REGISTRATION` solo envía `holderHint.maskedName` (`maskPersonName`), nunca `prefillData`. `POST /magic-tokens/:token/verify-holder` (`RATE_LIMITS.verifyHolder`, 8/10 min por IP + token) compara el WhatsApp con el titular `ACTIVE` de la reserva (`isSamePhone`, misma agencia; 401 `HOLDER_MISMATCH`, 409 `REGISTRATION_CLOSED`, 404 formato `validate`) y emite `holderAccessToken` sin estado (HMAC con clave derivada de `JWT_SECRET`, ligado a `bookingId` + magic token, 24 h; no es JWT, nunca abre sesión) + `prefillData`. `lookup-traveler` y `POST /bookings/public/register` exigen el header `X-Holder-Token` con `preHandler: requireHolderToken(...)` (401 `HOLDER_TOKEN_INVALID` antes de consultar). `bankAccounts` del Magic Link incluye `cardNumber` (`null` sin tarjeta) por **decisión del desarrollador (2026-11-30, instrucción directa; no revertir sin su autorización)**: el número de tarjeta se muestra en toda pantalla donde el viajero ve los datos bancarios de la agencia (Magic Link, estado de cuenta, etc.). No quites `cardNumber` de `bankAccounts` (ver G de `../CLAUDE.md`); alinear el PDF y el WhatsApp del front está pendiente.

## Multi-tenant

- Toda lectura o escritura por id filtra `agencyId` en el mismo `WHERE` (o valida el padre de la agencia antes de tocar hijos). Recurso ajeno → **404**, nunca 403.
- En rutas públicas el tenant sale del recurso (magic token, tour del folleto, token de staff), nunca del body ni de la query.
- Ids del cliente no confiables: `tourId` del body debe coincidir con el de la reserva; `passengerId` debe ser de una reserva activa del tour; `vehicleId`/`templateId` se resuelven contra la agencia.

## Base de datos y consultas

- Lecturas con relaciones: `db.query.<t>.findFirst/findMany({ where, with, columns })` con **lista blanca de columnas**, sobre todo en `travelers` (datos personales), `agencies` (bancarios) y `agency_users` (hash). Escrituras y agregados: query builder; métricas con `sql\`\``. Sin N+1 (usa JOIN, `inArray` o agregados SQL).
- `numeric(..., mode: "number")` → `Number(...)` antes de operar; sumas en SQL con `COALESCE(SUM(...), 0)`.
- Timestamps `mode: "string"`; asigna `updatedAt: new Date().toISOString()` en cada update (no hay trigger).
- Borrado lógico (`deletedAt`) en tours, viajeros y reservas; las lecturas filtran `isNull(x.deletedAt)`. No hay borrados físicos.
- **Schemas Zod:** sin `.default()` en un schema base que se reutilice con `.partial()` para PATCH; los defaults solo en `createTourBodySchema`. `brochureUrl` y `logoPath` no son escribibles por body.
- Cambiar el esquema: edita `schema.ts` → `npm run db:generate` → revisa el SQL → `db:migrate` solo con autorización. `phone_normalization_backup` vive fuera de Drizzle (nunca `db:push`). Con tablas grandes, crea índices a mano con `CREATE INDEX CONCURRENTLY`.

## Transacciones y concurrencia

- Dinero, cupo, asientos o varias tablas → `db.transaction(async (tx) => …)` usando `tx` en todo.
- Candados `FOR UPDATE` en **orden fijo tour → reserva**: tour con `BookingCapacityService.assertSeatsAvailable` (o el bloqueo del servicio de tours/asientos); reserva con `lockBookingForUpdate(tx, bookingId, agencyId)` (`modules/bookings/booking-lock.util.ts`, también valida pertenencia → 404).
- Toda mutación de dinero o grupo de una reserva empieza con `lockBookingForUpdate`. Todo flujo que **aumente** lugares llama a `assertSeatsAvailable` dentro de su transacción.
- Todo flujo que cambie lugares (`numberPassengers`), cargos o pagos termina con `BookingLedgerService.recalculate(tx, bookingId)` (reescribe la caché `totalPrice`/`amountPaid`/`paymentStatus` y llama a `syncStatus`); nunca se escriben esos tres campos a mano. El registro del formulario usa `BookingStatusService.syncStatus(tx, id, { formCompleted: true })`.
- Toda mutación del operador sobre un tour, sus reservas, pagos o asientos llama a `assertTourNotInAuditMode(tour)` antes de escribir (necesita `departureDateTime`, `returnDate`, `cancelledAt`). Excepciones en la regla 9 de `../CLAUDE.md`.
- **Auditoría por operador** (el `userId` sale de `request.user.id` y viaja por parámetro hasta el servicio): cancelación total de la reserva (`cancel-full` y cancelar tour, `markBookingCancelled`) → `bookings.cancelledAt/cancelledByUserId`; baja de acompañante → `booking_passengers.cancelledAt/cancelledByUserId`; transferencia → `transferredAt/transferredByUserId/previousTravelerId` solo si cambia de persona (corregir datos del mismo viajero no es transferencia); perfil, políticas, colores y logotipo de la agencia → `agencies.updatedByUserId` junto con `updatedAt`. Toda escritura nueva sobre estas entidades debe guardar al operador.
- **Camas de hospedaje al salir un pasajero:** baja de acompañante, `cancel-full` y cancelar tour llaman, dentro de su transacción, a `LodgingService.releaseAssignmentsForPassengers(tx, agencyId, passengerIds)` (única implementación, filtra por agencia). La transferencia NO la llama: el lugar conserva su cama (RB-RES-007).
- Los avisos in-app se insertan con la `tx` del flujo (`NotificationService.create(tx, …)`), solo desde acciones públicas del viajero.

## Utilidades obligatorias (única fuente de verdad)

- **Reglas de reserva** (`shared/utils/booking-rules.util.ts`): tamaño de grupo (`getExpectedGroupSize`), anticipo requerido, `isDepositCovered`, `calculateBookingStatus`, `getSellableCapacity`, `getBookingFormStatus` (`formStatus` del dashboard: de la reserva, nunca de los datos del viajero).
- **Cupo:** `BookingCapacityService` (`getOccupiedSeats`, `assertSeatsAvailable`).
- **Libro contable:** `computeBookingLedger` (`booking-ledger.util.ts`, ecuación única: obligación = lugares apartados × `unitPrice` + cargos vigentes, 0 lugares si CANCELLED; pagado neto = abonos sin VOID − REFUND; saldo = obligación − pagado neto; `refundableSurplus` = −saldo), `getValidPayments` (abonos que ve el cliente), `summarizeRefunds(ledger)`. Servicio: `BookingLedgerService` (`load`, `recalculate`, `insertPayment`, `assertCollectedInPesos`, `assertResolution` + `writeResolution` para bajas y cancelación total). **Pago:** `derivePaymentStatus` (`payment-status.util.ts`). Montos en mensajes: `formatMoney`.
- **Tour:** `getTourTemporalStatus` / `getTourLastActiveDate` (`tour-status.util.ts`), `assertTourNotInAuditMode` (`tour-audit-mode.util.ts`). Fechas de negocio en CDMX: `mexico-date.util.ts` (`getTodayInMexico`, `isFutureDate`, `isPastDate`).
- **Teléfonos:** `phoneSchema` / `optionalPhoneSchema` + `phoneCountrySchema` + `refinePhoneCountry` en el `superRefine`; solo E.164 (un número sin "+" ni país explícito es inválido); buscar con `eq(whatsappPhone, e164)`, comparar con `isSamePhone` (nunca `===` ni regex de 10 dígitos). Viajeros existentes en el registro: `fillEmptyTravelerFields`.
- **Croquis:** `layoutMapSchema`, `getLayoutSeats`, `getLayoutSeatLabels`, `getVehicleCapacity` (`vehicle-layout.util.ts`). Celdas válidas: `null`, `"AISLE"`, `SEAT`, `DRIVER`, `WC` (texto suelto inválido). `vehicles.templateId` es NOT NULL (FK `restrict`): `assignVehicle` con `vehicleId` exige unidad con plantilla (migración `0051`). Abordaje: `findBoardingPoint` (`boarding-point.util.ts`).
- **Tipo de destino** (independiente de `currency`: un tour internacional puede ir en MXN y uno nacional en USD; decisión del usuario, 2026-12-01): `tours.destinationType` (`DESTINATION_TYPE`: NATIONAL | INTERNATIONAL, default NATIONAL solo en `createTourBodySchema`, opcional en PATCH). `GET /travelers` devuelve `hasNationalTrips` y `hasInternationalTrips` (EXISTS sobre viajes activos no cancelados) y el historial trae `destinationType` por viaje. Se CONSERVAN por instrucción expresa del usuario a partir del feedback de una agencia de viajes (no es recomendación técnica); no los elimines sin su autorización. La migración `0052` recrea el enum y la columna (la `0051` la había borrado). El listado de `GET /travelers` calcula `tripCount`, `nextTour*` y los flags en **una sola agregación** (`TravelerService.getTripStats`, solo para los ids de la página, con query builder tipado): un viaje cuenta si el pasajero está `ACTIVE` en una reserva no cancelada ni borrada de un tour no borrado (titular o acompañante, incluso tours futuros y apartados sin pago o sin registro: `AWAITING_REGISTRATION` cuenta por decisión del usuario, 2026-12-01, para ser coherente con `tripCount` y el historial y para identificar leads que ya apartaron). No añadas subconsultas correlacionadas por fila.
- **Suscripción:** `isSubscriptionReadOnly` (`subscription.util.ts`); consulta del candado: `AgencySubscriptionService.isReadOnly`. Días para el vencimiento (`daysUntilExpiration` de `GET /agencies/subscription`): `computeDaysUntilExpiration`, con días calendario de CDMX y solo con la fecha de corte **registrada** (nunca el fin de mes de respaldo); `null` en Solo Lectura, `past_due` y `canceled`.
- **Activar suscripción a mano** (`src/db/activate-subscription.ts`): `computeActivatedPeriodEnd` (única regla: corte = base + `months × 30` días calendario CDMX al final del día; base = corte vigente si es futuro, si no hoy; en `trialing` siempre hoy; `months` 1–24). Deja `active`, limpia la baja programada y no toca `isActive` (avisa si es falso) ni `trialEndsAt`. Cada ejecución = un pago; `agencies` no tiene `slug`.
- **Hospedaje:** la habitación se define por sus camas (`matrimonialBeds`, `singleBeds`); capacidad, límites, disposición de lugares solo con `shared/utils/lodging-room.util.ts` (`getRoomCapacity`, `getRoomBedsError`, `getBedOfSlot`, `withoutBed`), nunca del body; `position` con `planRoomBatch` (`lodging.service.ts`). El body solo acepta `{ matrimonialBeds, singleBeds, quantity }`; `{ roomType, quantity }` da 400. La habitación se define solo por sus camas: no existe tipo heredado (`roomType`, enum `lodging_room_type` y su columna se eliminaron por decisión expresa del usuario; migración `0053`, aplicada en Neon el 2026-12-01) y ninguna respuesta lo incluye. "Pasajero vigente" = `activePassengerWhere` (única definición): las asignaciones de los demás no cuentan. Toda mutación pasa por `lockLodgingTour` (FOR UPDATE + Modo Auditoría). Validaciones de lugar con `room.capacity`. Eliminar una cama quita la cama completa del lugar y recorre los siguientes en orden ascendente. El hotel guarda datos opcionales `phone` (E.164, sin columna de país; `phoneCountry` solo valida la lada), `checkInNotes` y `stayNotes` (≤ 160), migración `0049`: el POST a un hotel existente por nombre solo actualiza los campos definidos (`undefined` = no tocar; `null` o "" = limpiar); `PATCH …/hotels/:hotelId` (nombre repetido en el tour → 409) y `DELETE …/hotels/:hotelId` (cascade a habitaciones y camas; cuenta pasajeros vigentes liberados) usan `lockLodgingTour`. El teléfono del hotel no sale en el enlace de staff ni en el pase de lista. Los borrados físicos (`deleteBed`, `deleteRoom`, `deleteHotel`, con el `userId`) insertan en la misma transacción un registro de solo inserción en `lodging_deletion_logs` (`action`, `summary` jsonb con la foto de lo borrado y los pasajeros vigentes liberados, `deletedByUserId`; `tourId`/`hotelId`/`roomId` sin FK para sobrevivir al borrado); las respuestas HTTP no cambian. Pruebas con la base en memoria `test/fake-lodging-db.ts` (evalúa JOIN, `=`, `<>`, `is null`, `in` y `orderBy` del SQL real; aplica los índices únicos fila por fila y el cascade habitación → asignaciones).
- **Enlace de staff:** `staff-share.util.ts` (token, vigencia, `describeStaffShare`, mensaje 404 único).
- **Archivos:** `shared/storage/uploads.ts` (`writeUpload`, `hasFileSignature` por magic bytes, `removeUpload` con prefijo del dueño). Nombres generados en el servidor (`tour-<id>-<ts>`, `agency-<id>-<ts>`). Rechazar una subida con el archivo en disco = lanzar `BusinessRuleError` (el `finally` borra antes de responder), nunca `reply.send`. URL pública: `<host>/public/uploads/…` (sin `/api`).
- **Enums del contrato:** desde `domain.constants.ts` (`PASSENGER_ROLE.TITULAR`, `z.enum(PASSENGER_ROLES)`…); nunca el texto a mano.

## Módulos (todos bajo `/api`)

`auth` (login, register-agency, me, logout, change-password) · `agencies` (perfil, subscription, subscription/cancel y /reactivate (solo `ADMIN`; regla 20), bank-accounts, policies, branding, logo) · `tours` (CRUD, brochure, vehicle, cancel, staff-share) · `tours-public` (`/tour-brochure/public/tours/:id`) · `bookings` (`/public/pre-booking`, `/bookings/public/register`, quick-booking, add-passenger, pending-slots, cancel-full, titular, charges/:chargeId/void, transfer) · `booking-passengers` (baja de acompañante) · `payments` (abono/reembolso, void) · `dashboards` (BFF del Centro de Control, objeto directo) · `tour-manifest` · `tour-seats` · `vehicles` (solo lectura) · `vehicle-templates` · `travelers` (listado, PATCH, DELETE = anonimizar, history) · `notifications` · `magic-tokens` (validate, verify-holder, lookup-traveler) · `staff-share` (`/public/staff-share/:token`, y su pase de lista `…/boarding`) · `boarding` (pase de lista del panel bajo `/tours`; `BoardingService` es la única lista de abordaje y la única marca, usada también por el enlace; regla 26) · `lodging` (hospedaje y rooming list: `GET /lodging/:tourId`, `POST /lodging/:tourId/rooms`, `PATCH /lodging/:tourId/rooms/:roomId`, `POST …/rooms/:roomId/assignments`, `DELETE …/rooms/:roomId/slots/:slotIndex`, `DELETE …/rooms/:roomId`, `DELETE …/rooms/:roomId/beds/:slotIndex`, `PATCH|DELETE /lodging/:tourId/hotels/:hotelId`; regla 27).

Contratos de cada endpoint: sección C de `../CLAUDE.md`. Reglas de negocio: sección D. Para el detalle de un flujo, lee el servicio (`booking.service.ts`, `payments.service.ts`, `tours.service.ts`, `magic-token.service.ts`, `dashboard.service.ts`).

**Cuentas bancarias (`AgencyBankAccountService`, tabla `agency_bank_accounts`):** hasta `AGENCY_BANK_ACCOUNTS_MAX` (2) por agencia, CLABE única por agencia (409 con `getErrorCode`), `position` = orden de alta con huecos (nuevas = max + 1), borrado físico (se permite borrar la última). El alta bloquea la fila de la agencia (`FOR UPDATE`) antes de contar. `agencies` ya no tiene columnas bancarias (migración `0046`); `GET/PATCH /agencies` usan proyección explícita. El Magic Link y el registro público envían `bankAccounts` (sin `id` ni `position`), cargadas en la misma consulta con `orderBy` position.

**Libro contable (migración `0047`):** `booking_charges` (solo inserción; hoy `CANCELLATION_RETENTION`, `amount` > 0, `collectedMxnEquivalent` en USD; se anulan con `voidedAt`/`voidedByUserId`/`voidedReason`). Anular un abono inserta `type: VOID` con `voidedPaymentId` (una por abono: validación + índice único parcial); en una reserva cancelada por el cliente además se anulan sus cargos y se crea uno nuevo por el pagado neto restante. `unitPrice` solo lo escribe el apartado. Baja y cancel-full reciben la resolución (`resolutionType` obligatorio con dinero disponible = pagado neto − cargos; retención y devolución combinables; baja: suma ≤ min(disponible, `unitPrice`); cancel-full: suma = disponible). REFUND suelto: solo con `refundableSurplus` > 0 (activa o cancelada), tope exacto. Titular → `PATCH /bookings/:id/titular` (adulto, swap de `isTitular`, token regenerado si cambia el WhatsApp). `POST /payments/...` acepta solo `PAYMENT | REFUND`.

**Capacidad del tour ↔ unidad:** `assignVehicle` (con la fila del tour bloqueada) exige `passengerSeats ≥ staffCapacity + max(ocupados, 1)` (ocupados con o sin anticipo, `getOccupiedSeats`; `getVehicleCapacity(...).passenger`) o responde 409 `VEHICLE_CAPACITY_INSUFFICIENT` (`VehicleCapacityInsufficientError`: `passengerSeats`, `occupiedSeats`, `staffCapacity`, `requiredSeats`). Si la unidad tiene menos asientos que `maxCapacity`, la baja a esos asientos en la misma transacción y responde `capacityAdjustment { previousMaxCapacity, newMaxCapacity }` (`null` si no ajusta; `maxCapacity` nunca sube solo). `updateTour` con unidad asignada responde 409 `MAX_CAPACITY_EXCEEDS_VEHICLE` (`passengerSeats`, `requestedMaxCapacity`) si `maxCapacity` **cambia** y supera sus asientos, y 409 `VEHICLE_CAPACITY_INSUFFICIENT` si cambia `staffCapacity` y la unidad no alcanza; sin vehículo o sin cambio de esos campos no se valida. `GET /tours/:id` agrega `vehicle { id, name, passengerSeats } | null` y el dashboard `maxCapacity` en la raíz.

**Asignar un asiento (OBS-039, 2026-11-30):** `updateSeatStatus` con `ASSIGNED` y sin `force` (Zod `force: z.boolean().optional()`), con la fila del tour bloqueada y tras validar croquis, pasajero y anticipo, y antes de escribir: etiqueta en `tour_blocked_seats` → `ConflictError` `SEAT_BLOCKED_FOR_STAFF`; otro pasajero `ACTIVE` (reserva no cancelada ni borrada, `travelerId` distinto) con esa etiqueta → `SeatAlreadyOccupiedError` `SEAT_ALREADY_OCCUPIED`, cuyo `occupantName` propaga `app.setErrorHandler`. Con `force: true` se libera al ocupante y al bloqueo como antes; el mismo pasajero en su asiento es idempotente. Códigos en `CONFLICT_CODES`.

**Cupo de staff:** `assignedStaffSeats` = `TourSeatsService.getStaffSeatLabels` (bloqueos de `tour_blocked_seats`; el croquis no tiene asientos de staff fijos, así que todos son liberables), única definición para `PATCH /seats/...` (BLOCKED) y `PATCH /tours/:id`; ambos leen `staffCapacity` con la fila del tour bloqueada (`FOR UPDATE`). Cambiar `staffCapacity` por debajo → 409 `STAFF_SEATS_EXCEED_CAPACITY` (`StaffSeatsExceedCapacityError`: `assignedStaffSeats`, `requestedStaffCapacity`, `releasableSeatLabels`). `releaseStaffSeats` (etiquetas sin repetir) borra esos bloqueos en la misma transacción antes de validar (404 si alguno no está bloqueado); nunca se liberan bloqueos no listados.

**Correo del viajero:** opcional en `POST /bookings/public/register` (titular y acompañantes) y `PATCH /travelers/:id` (`optionalEmailSchema`: ausente → sin cambio; `null`, "" o "N/A" → `null`; con texto, formato). En el registro un correo vacío no borra el guardado (`fillEmptyTravelerFields`). Transferencia y apartado rápido conservan sus reglas.

**Magic Link (`MagicTokenService.validate`):** el grupo (titular, acompañantes, `passengers`, `hasMinors`, prefill del registro) se arma solo con pasajeros `ACTIVE`; el `depositAmount` de `PENDING_PAYMENT` es `getRequiredDeposit(depositPerPerson, getExpectedGroupSize(...))` (lugares apartados, regla 8), nunca × filas de pasajeros.

## Pruebas

- `test/setup.ts` fuerza una `DATABASE_URL` inalcanzable: **ninguna prueba toca Neon**; toda consulta se simula.
- Rutas reales con `buildApp()` / `createTestApp()` + `app.inject()`; sesión con `sessionCookie()`; servicios o `db.query.*` con `mock.method`. `rowMatches()` (`test/helpers.ts`) evalúa un `where` de Drizzle para afirmar el filtro por `agencyId`; `chain(result)` simula un query builder. Flujos financieros de punta a punta con la base en memoria `test/fake-ledger-db.ts` (incluye `bookingCharges`).
- Los archivos corren en paralelo: una prueba que escriba en `public/uploads/` usa prefijos propios (otro tour u otra agencia).
- Todo cambio de regla o endpoint lleva su prueba en el archivo del dominio (`test/<dominio>.test.ts`).

## Al modificar el backend

- Si cambias una respuesta, un enum o una ruta: actualiza el schema/hook del front y la sección C de `../CLAUDE.md`. Los schemas Zod están duplicados en ambos repos (tabla en C).
- Revisa la sección G de `../CLAUDE.md` antes de tocar ocupación, `paymentStatus`, magic tokens o asientos.
- Documentación: aquí solo la regla o el patrón vigente, en pocas líneas (sin "corregido el…", "antes…" ni conteos de pruebas). El historial va a `../reporte-mvp.md`.
