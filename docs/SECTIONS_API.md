# Sections API

Sections are user-defined, ordered buckets of live groups/channels (e.g. "NBA", "NFL"). This reference is written for scripted/AI-agent use. Base URL: `http://<host>:3000`. All bodies and responses are JSON. In single-user mode no auth cookie or Origin header is needed. Errors are `{"error": "..."}` with 400 (bad input) or 404 (unknown section id).

## Semantics

A section = **rules** (match by name, case-insensitive) + **items** (manual references by provider id).

- Rule: `{target: "group"|"channel", op: "contains"|"starts_with"|"ends_with"|"equals"|"regex", value, exclude?}`. `value` is 1-200 chars; `regex` is compiled case-insensitively and must be valid. `group` rules match the group (category) name; `channel` rules match the channel name.
- Item: `{sourceId, itemType: "group"|"channel", itemId, exclude?}`. `itemId` is the provider's category_id / stream_id (string). Manual includes and excludes.
- Only live groups/channels are considered. `is_hidden` is ignored.

Resolution:

- `groups = (manual group includes + groups matching include group-rules) - (manual group excludes + groups matching exclude group-rules)`
- `channels = (all channels in groups + manual channel includes + channels matching include channel-rules)` minus channels in excluded groups, manual channel excludes, and channels matching exclude channel-rules. Excludes always win.
- Channels are ordered by group name, then channel name (case-insensitive).
- Membership is stored by provider ids, so it survives re-syncs. Items whose ids no longer exist resolve to nothing and are flagged `stale: true` in `GET /api/sections/:id` so they can be cleaned up.
- Section names: trimmed, 1-64 chars, unique case-insensitively (across all levels).

## Reserved name: "Favorites"

A top-level section named exactly `Favorites` (case-insensitive) is used by the UI as the definition of the sidebar's Favorites. It is not rendered as a normal section: the sidebar shows starred channels together with the section's channels (a folder with "Starred", "Favorites (other)" and its subsections if it has any), and the Guide's "Favorites" filter uses the same union. The API treats it like any other section.

## Nesting (subsections)

A section may have subsections, exactly one level deep: a section can have a `parentId` only if that parent is top-level, and a section that has children cannot be given a parent (both 400).

- A subsection resolves from its own rules/items only. A parent resolves to its own definition UNION all its children's channels and groups (deduped, same ordering); its `counts` are the combined ones. `rules`/`items` on a parent are only its own definition.
- `position` orders siblings. `GET /api/sections` and `/resolved` return tree order (parent, its children, next parent) and include `parentId`; parents with children also carry `childIds`.
- Create with `parentId`; re-parent with `PATCH {parentId: <id>|null}` (appended to the new siblings).
- `DELETE /api/sections/:id` on a parent with children is a 400 unless `?cascade=true`, which deletes the children too.
- `PUT /api/sections/order {ids}` reorders top-level sections (exactly the top-level ids); `{parentId, ids}` reorders that parent's children (exactly its children).
- `GET /api/sections/:id` adds `parentId` and `children: [{id, name, counts}]`.
- Config: top-level entries may carry `children: [{name, rules, items}]`; a child carrying `children` is a 400. Dry-run output nests children under their parent, parents with combined counts.

```json
{"version": 1, "sections": [
  {"name": "Regional Sports", "rules": [], "items": [], "children": [
    {"name": "Bay Area", "rules": [{"target": "group", "op": "contains", "value": "BAY AREA"}], "items": []},
    {"name": "SoCal",    "rules": [{"target": "group", "op": "contains", "value": "SOCAL"}],    "items": []}
  ]}
]}
```

## Endpoints

```sh
H='Content-Type: application/json'; B=http://<host>:3000

# List sections (rules, items, counts), ordered by position
curl $B/api/sections

# Lean payload for the sidebar: groups + channel ids per section
curl $B/api/sections/resolved          # [{id,name,position,groups:[{sourceId,categoryId,name}],channels:[{sourceId,streamId}]}]

# Detail: rules, items (with names, stale flags), resolved groups with channelCount
curl $B/api/sections/3

# Create (appended at the end) -> 201
curl -X POST $B/api/sections -H "$H" -d '{"name":"NBA","rules":[
  {"target":"group","op":"contains","value":"NBA"},
  {"target":"group","op":"contains","value":"WNBA","exclude":true}]}'

# Patch: name/rules/items; rules and items, when present, REPLACE the existing lists
curl -X PATCH $B/api/sections/3 -H "$H" -d '{"name":"Basketball"}'

# Delete (a parent with subsections needs ?cascade=true)
curl -X DELETE $B/api/sections/3

# Reorder: ids must be exactly the top-level section ids (add "parentId":N to reorder N's children)
curl -X PUT $B/api/sections/order -H "$H" -d '{"ids":[4,3,5]}'

# Add / remove one manual item (POST is an idempotent upsert; DELETE takes the same fields as body or query)
curl -X POST   $B/api/sections/3/items -H "$H" -d '{"sourceId":1,"itemType":"channel","itemId":"131","exclude":false}'
curl -X DELETE "$B/api/sections/3/items?sourceId=1&itemType=channel&itemId=131"

# Preview an unsaved definition (writes nothing)
curl -X POST $B/api/sections/preview -H "$H" -d '{"rules":[{"target":"group","op":"contains","value":"NFL"}]}'
#  -> {groups:[{sourceId,categoryId,name,channelCount}], channelCount, sampleChannels:[first 50 {sourceId,streamId,name,group}]}

# Discover live groups with channel counts and which sections include each whole group
curl "$B/api/sections/groups?search=ppv&limit=100"

# Declarative export
curl $B/api/sections/config            # {version:1, sections:[{name, rules, items}]}  (item `name` is informational, ignored on import)

# Declarative import: replaces ALL sections atomically; positions follow array order.
# Sections whose name already exists keep their id. Any invalid entry -> 400 and nothing changes.
curl -X PUT "$B/api/sections/config?dryRun=true" -H "$H" -d @config.json   # writes nothing; returns per-section {name, groupCount, groups:[names], channelCount}
curl -X PUT "$B/api/sections/config"             -H "$H" -d @config.json   # applies; same shape plus ids
```

## Recommended workflow

1. `GET /api/sections/groups?search=...` to discover group names and counts.
2. `POST /api/sections/preview` with candidate rules; check `groups` and `sampleChannels`, adjust.
3. Build the full config (start from `GET /api/sections/config`), then `PUT /api/sections/config?dryRun=true` and review.
4. `PUT /api/sections/config` to apply.
5. Periodically `GET /api/sections/:id` and remove `stale` items (or re-PUT the config without them).

## Related

`GET /api/proxy/xtream/:sourceId/live_streams?fields=lite` returns only `{stream_id, name, stream_icon, epg_channel_id, category_id}` per channel. JSON responses under `/api/sections` and `/api/proxy/xtream` are gzip-compressed when the client sends `Accept-Encoding: gzip`.
