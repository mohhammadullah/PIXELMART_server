# PixelMart Server

Express 5 + strict TypeScript API for the PixelMart marketplace. Phase 1 provides
the modular foundation: validated environment, structured JSON logging, request
IDs, security middleware, validation helpers, centralized errors and a truthful
health endpoint.

## Scripts

| Command | Purpose |
|---|---|
| `npm run dev` | Development server with watch |
| `npm run build` | Compile to `dist/` |
| `npm run start` | Serve the compiled app |
| `npm run lint` | ESLint |
| `npm run type-check` | TypeScript strict check |
| `node scripts/health-check.mjs` | Verify a running server |

## Local setup

```bash
npm install
cp .env.example .env
npm run dev
```

`GET /health` returns liveness data read from the process itself. No secrets,
database models, authentication, payments or AI are present in this phase.

## Structure

```
src/
  config/       env validation, JSON logger
  controllers/  route handlers
  errors/       application error types
  middleware/   security, context, logging, validation, errors
  routes/       route definitions
  types/        ambient declarations
```
