# Qaira Sample · Petstore Lite

A trimmed Petstore OpenAPI 3.0.3 spec for exercising Qaira API
testing skills. Three resources (pets, orders, users), eight
endpoints, just enough variation in auth, error codes, and pagination
to show every Qaira API skill on something realistic without dragging
in the full Swagger Petstore.

There is **no server provided** — the spec _is_ the contract. Qaira
generates contract tests against the schema; running them needs an
implementation behind `http://localhost:8080/api/v1` (or whatever you
override `--base-url` to).

## Try Qaira against it

```bash
qaira test --type=api \
  --openapi-path examples/sample-openapi-spec/petstore-lite.yaml \
  "create a pet, fetch it, then place an order"
```

The generated spec lives under `tests/api/` and uses the OpenAPI's
schemas as oracles for response validation.

## What's covered

| Endpoint                | Auth   | Notable shape                                  |
| ----------------------- | ------ | ---------------------------------------------- |
| `GET /pets`             | bearer | paginated (`limit`), filter (`status`)         |
| `POST /pets`            | bearer | required body, 400 on schema violation         |
| `GET /pets/{petId}`     | bearer | integer path param, 404 path                   |
| `DELETE /pets/{petId}`  | bearer | 204 on success, idempotency-relevant           |
| `POST /orders`          | bearer | foreign-key reference (`petId`) + bounds check |
| `GET /orders/{orderId}` | bearer | UUID path param                                |
| `GET /users/me`         | bearer | unauth-only error path                         |
