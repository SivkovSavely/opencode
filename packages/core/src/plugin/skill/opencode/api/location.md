# location

## GET /api/location

Resolve the requested location or the server default location.

Returns: `Location.PublicInfo`

## POST /api/location/reload

Validate and rebuild every loaded location when idle. Returns a conflict while busy. Emits location.shutdown for client recovery and responds once all replacement builds settle.

Returns: nothing

## Types

- `Location.PublicInfo`: `{ directory: string; project: { id, directory, canonical } }`
