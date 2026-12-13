# Domain Idea Agent — HTTP API reference

Base URL: `https://domain-agent-api.l92-labs.com`

Idea → ranked domain candidates, builder-namespace checks, brand-name candidates, and watchlists. Usable by humans (web) **and** agents (MCP).

Every request/response body below is defined by a Zod schema in `packages/schemas` (the single source of truth for the API contract). This document is **generated** from those schemas — run `pnpm docs:api` to regenerate; the sync test fails on any drift.

**Error envelope (§4):** every non-2xx response is `{ error: { code, message } }`. See [`ApiError`](#apierror) below.

## Contents

- **System**
  - [`GET /healthz`](#get-healthz)
  - [`GET /api/handoff`](#get-api-handoff)
  - [`POST /api/event`](#post-api-event)
- **Core**
  - [`POST /api/suggest`](#post-api-suggest)
  - [`POST /api/suggest/stream`](#post-api-suggest-stream)
  - [`POST /api/check`](#post-api-check)
  - [`POST /api/rewrite`](#post-api-rewrite)
- **Enrichment**
  - [`POST /api/namespace`](#post-api-namespace)
  - [`POST /api/deepcheck`](#post-api-deepcheck)
- **Watchlist**
  - [`GET /api/watchlist`](#get-api-watchlist)
  - [`POST /api/watchlist`](#post-api-watchlist)
  - [`DELETE /api/watchlist/{id}`](#delete-api-watchlist-id)
- [MCP — /mcp](#mcp--mcp-streamable-http)

---

## System

### `GET /healthz`

**Liveness probe + active availability provider**

Returns `200` with `{ ok: true, provider }` as long as the Worker is reachable and the configured availability provider (registrar | rdap | hybrid) constructed successfully. Constructing the provider validates the required runtime secrets, so a misconfigured hybrid deployment fails closed here instead of reporting false health.

- **Auth:** None

#### Responses

| Status | Description | Body |
| --- | --- | --- |
| 200 | Worker is healthy; names the active availability provider. | JSON schema below |

##### 200 body

_Worker is healthy; names the active availability provider._

```json
{
  "type": "object",
  "properties": {
    "ok": {
      "type": "boolean",
      "const": true
    },
    "provider": {
      "type": "string",
      "enum": [
        "registrar",
        "rdap",
        "hybrid"
      ]
    }
  },
  "required": [
    "ok",
    "provider"
  ],
  "additionalProperties": false
}
```

---

### `GET /api/handoff`

**Counted redirect to the account-neutral registrar**

Server-side 302 to the hardcoded, account-neutral Cloudflare Registrar handoff URL. Exists so the "user clicked Buy" conversion event is measurable server-side (a single `console.log` metric line keyed by TLD), not only via best-effort client telemetry. No account id, operator info, or per-user token is forwarded; the `domain` query is used only to derive the TLD for the metric. Invalid domains still 302 (the navigation intent was real).

- **Auth:** None

#### Responses

| Status | Description | Body |
| --- | --- | --- |
| 302 | Redirect to the Cloudflare Registrar handoff URL. | — |

---

### `POST /api/event`

**Anonymous client telemetry (fire-and-forget)**

The web client fires a one-line JSON event for measurable in-product actions (copy, shortlist, compare, find-more, refine-language, handoff click). The server's ONLY job is to drop these onto `console.log` inside the standard metric envelope — there is no Analytics Engine, no D1/KV write; log retention IS the retention contract. A strict event-name allowlist bounds the volume. Returns 204 on success and on soft-failure; telemetry must never become a UX problem.

- **Auth:** None
- **Rate limit:** 60/hour/IP (anon event bucket).

#### Responses

| Status | Description | Body |
| --- | --- | --- |
| 204 | Accepted (no body). Also returned for soft-failures. | — |
| 400 | Validation error (unknown event / malformed props). | JSON schema below |
| 413 | Payload too large (>1024 bytes). | JSON schema below |
| 429 | Rate limit exceeded. | JSON schema below |

##### 400 body

_Validation error (unknown event / malformed props)._

```json
{
  "type": "object",
  "properties": {
    "error": {
      "type": "object",
      "properties": {
        "code": {
          "type": "string"
        },
        "message": {
          "type": "string"
        }
      },
      "required": [
        "code",
        "message"
      ],
      "additionalProperties": false
    }
  },
  "required": [
    "error"
  ],
  "additionalProperties": false
}
```

##### 413 body

_Payload too large (>1024 bytes)._

```json
{
  "type": "object",
  "properties": {
    "error": {
      "type": "object",
      "properties": {
        "code": {
          "type": "string"
        },
        "message": {
          "type": "string"
        }
      },
      "required": [
        "code",
        "message"
      ],
      "additionalProperties": false
    }
  },
  "required": [
    "error"
  ],
  "additionalProperties": false
}
```

##### 429 body

_Rate limit exceeded._

```json
{
  "type": "object",
  "properties": {
    "error": {
      "type": "object",
      "properties": {
        "code": {
          "type": "string"
        },
        "message": {
          "type": "string"
        }
      },
      "required": [
        "code",
        "message"
      ],
      "additionalProperties": false
    }
  },
  "required": [
    "error"
  ],
  "additionalProperties": false
}
```

---

## Core

### `POST /api/suggest`

**Generate ranked domain candidates for an idea**

The core pipeline. Generates a fixed candidate pool from the idea + constraints, scores each name on a TLD-independent base (brandability/length/pronounceability/clean/trademark), then attaches a ranked `tlds[]` array per name with per-ending availability, price, and (in professional mode) enrichment + advisory verdict.

**Modes** (M2.1): `explore` (default) is free-signal only — zero Brave/AI web-review calls (ADR-9). `professional` runs a bounded wider-web screen (≤30 Brave searches, ≤30 AI reviews, at most two rounds) and is **Pro-gated**. The canonical field is `constraints.searchMode`; the legacy `constraints.ownableOnly` is still accepted for rolling deployment.

**TLD truth** (M1.9): the 100-check availability budget can cap the per-name TLD set; the response reports `requestedTlds` vs. `checkedTlds` + a `capHit` flag so a caller never assumes the full requested set was probed.

- **Auth:** Optional Bearer (Turnstile for anonymous)
- **Rate limit:** Anon: suggest bucket (per-IP token bucket). Pro: elevated key-scoped bucket. Professional mode additionally requires a Pro key.
- **Turnstile:** anonymous callers MUST pass a Turnstile token (`turnstileToken`).

#### Request body

Idea + optional constraints + (anon) Turnstile token.

```json
{
  "type": "object",
  "properties": {
    "idea": {
      "type": "string",
      "minLength": 10,
      "maxLength": 500
    },
    "constraints": {
      "type": "object",
      "properties": {
        "tlds": {
          "type": "array",
          "items": {
            "type": "string",
            "minLength": 1
          }
        },
        "maxLength": {
          "type": "integer",
          "minimum": 3,
          "maximum": 20,
          "default": 15
        },
        "language": {
          "type": "string",
          "minLength": 2,
          "maxLength": 8,
          "default": "en"
        },
        "allowHyphens": {
          "type": "boolean",
          "default": false
        },
        "count": {
          "type": "integer",
          "minimum": 1,
          "maximum": 50,
          "default": 20
        },
        "direction": {
          "type": "string",
          "minLength": 1,
          "maxLength": 300
        },
        "searchMode": {
          "type": "string",
          "enum": [
            "explore",
            "professional"
          ]
        },
        "ownableOnly": {
          "type": "boolean"
        },
        "endingsPerName": {
          "type": "integer",
          "minimum": 1,
          "maximum": 12
        }
      },
      "additionalProperties": false,
      "default": {}
    },
    "turnstileToken": {
      "type": "string",
      "minLength": 1
    }
  },
  "required": [
    "idea"
  ],
  "additionalProperties": false
}
```

#### Responses

| Status | Description | Body |
| --- | --- | --- |
| 200 | One `NameResult` row per unique candidate, with ranked `tlds[]`. Includes mode/budget truth fields and (professional mode) `webRejected`, `budget`, `findMore`. | JSON schema below |
| 400 | Validation error (bad idea/constraints/Turnstile). | JSON schema below |
| 403 | Professional mode requested without a Pro-tier key. | JSON schema below |
| 429 | Rate limit exceeded (anon or key-scoped bucket). | JSON schema below |
| 503 | Upstream name-generation provider unavailable. | JSON schema below |

##### 200 body

_One `NameResult` row per unique candidate, with ranked `tlds[]`. Includes mode/budget truth fields and (professional mode) `webRejected`, `budget`, `findMore`._

```json
{
  "type": "object",
  "properties": {
    "results": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "name": {
            "type": "string"
          },
          "score": {
            "type": "number",
            "minimum": 0,
            "maximum": 100
          },
          "scoreBreakdown": {
            "type": "object",
            "additionalProperties": {
              "type": "number"
            }
          },
          "crowding": {
            "type": "string",
            "enum": [
              "low",
              "medium",
              "high",
              "unknown"
            ]
          },
          "tlds": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "tld": {
                  "type": "string"
                },
                "domain": {
                  "type": "string"
                },
                "available": {
                  "type": [
                    "boolean",
                    "null"
                  ]
                },
                "priceUsd": {
                  "type": [
                    "number",
                    "null"
                  ]
                },
                "tier": {
                  "type": "integer",
                  "minimum": 1,
                  "maximum": 3
                },
                "score": {
                  "type": "number",
                  "minimum": 0,
                  "maximum": 100
                },
                "ideaFit": {
                  "type": "boolean"
                },
                "meaning": {
                  "type": "string"
                },
                "registerUrl": {
                  "type": [
                    "string",
                    "null"
                  ]
                },
                "availabilitySource": {
                  "type": "string",
                  "enum": [
                    "registrar",
                    "rdap",
                    "whois"
                  ]
                },
                "availabilityReason": {
                  "type": [
                    "string",
                    "null"
                  ]
                },
                "expiresAt": {
                  "type": [
                    "string",
                    "null"
                  ]
                },
                "registerLinks": {
                  "type": "array",
                  "items": {
                    "type": "object",
                    "properties": {
                      "registrar": {
                        "type": "string"
                      },
                      "url": {
                        "type": "string",
                        "format": "uri"
                      }
                    },
                    "required": [
                      "registrar",
                      "url"
                    ],
                    "additionalProperties": false
                  },
                  "maxItems": 4
                }
              },
              "required": [
                "tld",
                "domain",
                "available",
                "priceUsd",
                "tier",
                "score",
                "registerUrl"
              ],
              "additionalProperties": false
            }
          },
          "enrichment": {
            "anyOf": [
              {
                "type": "object",
                "properties": {
                  "namespaces": {
                    "type": "object",
                    "additionalProperties": {
                      "type": "string",
                      "enum": [
                        "available",
                        "taken",
                        "unknown"
                      ]
                    },
                    "propertyNames": {
                      "enum": [
                        "github",
                        "npm",
                        "pypi",
                        "crates",
                        "docker",
                        "gitlab",
                        "rubygems",
                        "nuget",
                        "jsr",
                        "homebrew",
                        "huggingface",
                        "bluesky"
                      ]
                    }
                  },
                  "history": {
                    "type": "object",
                    "properties": {
                      "hadWaybackSnapshots": {
                        "type": "boolean"
                      },
                      "firstSeenYear": {
                        "anyOf": [
                          {
                            "type": "integer"
                          },
                          {
                            "type": "null"
                          }
                        ]
                      },
                      "hadTlsCert": {
                        "type": "boolean"
                      },
                      "resolvesNow": {
                        "type": "boolean"
                      },
                      "hasMx": {
                        "type": "boolean"
                      },
                      "probes": {
                        "type": "object",
                        "properties": {
                          "wayback": {
                            "type": "string",
                            "enum": [
                              "ok",
                              "fail"
                            ]
                          },
                          "crt": {
                            "$ref": "#/properties/results/items/properties/enrichment/anyOf/0/properties/history/properties/probes/properties/wayback"
                          },
                          "dns": {
                            "$ref": "#/properties/results/items/properties/enrichment/anyOf/0/properties/history/properties/probes/properties/wayback"
                          }
                        },
                        "required": [
                          "wayback",
                          "crt",
                          "dns"
                        ],
                        "additionalProperties": false
                      }
                    },
                    "required": [
                      "hadWaybackSnapshots",
                      "firstSeenYear",
                      "hadTlsCert",
                      "resolvesNow",
                      "hasMx"
                    ],
                    "additionalProperties": false
                  },
                  "collision": {
                    "type": "string",
                    "enum": [
                      "likely",
                      "unlikely",
                      "unknown"
                    ]
                  },
                  "liability": {
                    "type": "string",
                    "enum": [
                      "clean",
                      "prior_use",
                      "unknown"
                    ]
                  },
                  "collisionExact": {
                    "type": "string",
                    "enum": [
                      "likely",
                      "unlikely",
                      "unknown"
                    ]
                  },
                  "collisionEntity": {
                    "type": "string",
                    "enum": [
                      "likely",
                      "unlikely",
                      "unknown"
                    ]
                  }
                },
                "required": [
                  "namespaces",
                  "history",
                  "collision",
                  "liability"
                ],
                "additionalProperties": false
              },
              {
                "type": "null"
              }
            ]
          },
          "web": {
            "type": "object",
            "properties": {
              "resultCount": {
                "type": "integer"
              },
              "results": {
                "type": "array",
                "items": {
                  "type": "object",
                  "properties": {
                    "title": {
                      "type": "string"
                    },
                    "url": {
                      "type": "string",
                      "format": "uri"
                    },
                    "description": {
                      "type": "string"
                    },
                    "host": {
                      "type": "string"
                    },
                    "nameMatch": {
                      "type": "boolean"
                    },
                    "relevance": {
                      "type": "string",
                      "enum": [
                        "direct",
                        "related",
                        "incidental"
                      ]
                    },
                    "relevanceReason": {
                      "type": "string"
                    }
                  },
                  "required": [
                    "title",
                    "url",
                    "description"
                  ],
                  "additionalProperties": false
                }
              },
              "analysis": {
                "type": "object",
                "properties": {
                  "level": {
                    "type": "string",
                    "enum": [
                      "clear",
                      "light",
                      "moderate",
                      "strong"
                    ]
                  },
                  "exactMatchCount": {
                    "type": "integer",
                    "minimum": 0
                  },
                  "distinctHostCount": {
                    "type": "integer",
                    "minimum": 0
                  },
                  "summary": {
                    "type": "string"
                  },
                  "findings": {
                    "type": "array",
                    "items": {
                      "type": "string"
                    },
                    "maxItems": 3
                  },
                  "source": {
                    "type": "string",
                    "enum": [
                      "ai",
                      "heuristic"
                    ]
                  }
                },
                "required": [
                  "level",
                  "exactMatchCount",
                  "distinctHostCount"
                ],
                "additionalProperties": false
              }
            },
            "required": [
              "resultCount",
              "results"
            ],
            "additionalProperties": false
          },
          "signals": {
            "type": "object",
            "properties": {
              "radioAmbiguity": {
                "type": "string",
                "enum": [
                  "none",
                  "low",
                  "high"
                ]
              },
              "typoRisk": {
                "$ref": "#/properties/results/items/properties/signals/properties/radioAmbiguity"
              },
              "tmProximity": {
                "type": "object",
                "properties": {
                  "level": {
                    "type": "string",
                    "enum": [
                      "none",
                      "low",
                      "high"
                    ]
                  },
                  "match": {
                    "type": "string"
                  }
                },
                "required": [
                  "level"
                ],
                "additionalProperties": false
              }
            },
            "required": [
              "radioAmbiguity",
              "typoRisk"
            ],
            "additionalProperties": false
          },
          "crossLanguageCollision": {
            "type": "string",
            "enum": [
              "none",
              "possible",
              "likely"
            ]
          },
          "verdict": {
            "type": "string",
            "enum": [
              "strong-candidate",
              "usable",
              "needs-caution"
            ]
          },
          "verdictReasons": {
            "type": "array",
            "items": {
              "type": "string"
            }
          },
          "survivalEvidence": {
            "type": "array",
            "items": {
              "type": "string"
            }
          },
          "rationale": {
            "type": "string",
            "minLength": 1,
            "maxLength": 240
          }
        },
        "required": [
          "name",
          "score",
          "scoreBreakdown",
          "crowding",
          "tlds"
        ],
        "additionalProperties": false
      }
    },
    "webRejected": {
      "type": "array",
      "items": {
        "$ref": "#/properties/results/items"
      }
    },
    "requestedTlds": {
      "type": "array",
      "items": {
        "type": "string"
      }
    },
    "checkedTlds": {
      "type": "array",
      "items": {
        "type": "string"
      }
    },
    "requestedTldCount": {
      "type": "integer",
      "minimum": 0
    },
    "checkedTldCount": {
      "type": "integer",
      "minimum": 0
    },
    "capHit": {
      "type": "boolean"
    },
    "searchId": {
      "type": "string"
    },
    "mode": {
      "type": "string",
      "enum": [
        "explore",
        "professional"
      ]
    },
    "professionalSummary": {
      "type": "string"
    },
    "budget": {
      "type": "object",
      "properties": {
        "rounds": {
          "type": "integer",
          "minimum": 1,
          "maximum": 2
        },
        "availabilityChecks": {
          "type": "integer",
          "minimum": 0
        },
        "braveSearches": {
          "type": "integer",
          "minimum": 0
        },
        "aiReviews": {
          "type": "integer",
          "minimum": 0
        },
        "rejectedSinceRound1": {
          "type": "integer",
          "minimum": 0
        }
      },
      "required": [
        "rounds",
        "availabilityChecks",
        "braveSearches",
        "aiReviews"
      ],
      "additionalProperties": false
    },
    "findMore": {
      "type": "object",
      "properties": {
        "instruction": {
          "type": "string"
        },
        "avoid": {
          "type": "array",
          "items": {
            "type": "object",
            "properties": {
              "name": {
                "type": "string"
              },
              "reason": {
                "type": "string"
              }
            },
            "required": [
              "name",
              "reason"
            ],
            "additionalProperties": false
          },
          "maxItems": 30
        }
      },
      "required": [
        "instruction",
        "avoid"
      ],
      "additionalProperties": false
    }
  },
  "required": [
    "results",
    "searchId"
  ],
  "additionalProperties": false
}
```

##### 400 body

_Validation error (bad idea/constraints/Turnstile)._

```json
{
  "type": "object",
  "properties": {
    "error": {
      "type": "object",
      "properties": {
        "code": {
          "type": "string"
        },
        "message": {
          "type": "string"
        }
      },
      "required": [
        "code",
        "message"
      ],
      "additionalProperties": false
    }
  },
  "required": [
    "error"
  ],
  "additionalProperties": false
}
```

##### 403 body

_Professional mode requested without a Pro-tier key._

```json
{
  "type": "object",
  "properties": {
    "error": {
      "type": "object",
      "properties": {
        "code": {
          "type": "string"
        },
        "message": {
          "type": "string"
        }
      },
      "required": [
        "code",
        "message"
      ],
      "additionalProperties": false
    }
  },
  "required": [
    "error"
  ],
  "additionalProperties": false
}
```

##### 429 body

_Rate limit exceeded (anon or key-scoped bucket)._

```json
{
  "type": "object",
  "properties": {
    "error": {
      "type": "object",
      "properties": {
        "code": {
          "type": "string"
        },
        "message": {
          "type": "string"
        }
      },
      "required": [
        "code",
        "message"
      ],
      "additionalProperties": false
    }
  },
  "required": [
    "error"
  ],
  "additionalProperties": false
}
```

##### 503 body

_Upstream name-generation provider unavailable._

```json
{
  "type": "object",
  "properties": {
    "error": {
      "type": "object",
      "properties": {
        "code": {
          "type": "string"
        },
        "message": {
          "type": "string"
        }
      },
      "required": [
        "code",
        "message"
      ],
      "additionalProperties": false
    }
  },
  "required": [
    "error"
  ],
  "additionalProperties": false
}
```

---

### `POST /api/suggest/stream`

**Suggest pipeline as a progressive NDJSON stream**

The exact `/api/suggest` pipeline, streamed: one JSON event per line (`status` stage changes, provisional `rows` after availability and after research, then the authoritative `results` / `rejected` / `summary` events, terminal `done`). Progress events are hints only — the final `results` event is the validated shortlist. Guards (Turnstile, Pro gating, rate limits) are identical and still return plain JSON errors before the stream starts. Older clients can ignore the stream entirely and keep using `/api/suggest`.

- **Auth:** Optional Bearer (Turnstile for anonymous)
- **Rate limit:** Shares the suggest bucket (per-IP / key-scoped).
- **Turnstile:** anonymous callers MUST pass a Turnstile token (`turnstileToken`).

#### Request body

Identical body to /api/suggest.

```json
{
  "type": "object",
  "properties": {
    "idea": {
      "type": "string",
      "minLength": 10,
      "maxLength": 500
    },
    "constraints": {
      "type": "object",
      "properties": {
        "tlds": {
          "type": "array",
          "items": {
            "type": "string",
            "minLength": 1
          }
        },
        "maxLength": {
          "type": "integer",
          "minimum": 3,
          "maximum": 20,
          "default": 15
        },
        "language": {
          "type": "string",
          "minLength": 2,
          "maxLength": 8,
          "default": "en"
        },
        "allowHyphens": {
          "type": "boolean",
          "default": false
        },
        "count": {
          "type": "integer",
          "minimum": 1,
          "maximum": 50,
          "default": 20
        },
        "direction": {
          "type": "string",
          "minLength": 1,
          "maxLength": 300
        },
        "searchMode": {
          "type": "string",
          "enum": [
            "explore",
            "professional"
          ]
        },
        "ownableOnly": {
          "type": "boolean"
        },
        "endingsPerName": {
          "type": "integer",
          "minimum": 1,
          "maximum": 12
        }
      },
      "additionalProperties": false,
      "default": {}
    },
    "turnstileToken": {
      "type": "string",
      "minLength": 1
    }
  },
  "required": [
    "idea"
  ],
  "additionalProperties": false
}
```

#### Responses

| Status | Description | Body |
| --- | --- | --- |
| 200 | `application/x-ndjson` — one JSON pipeline event per line, flushed per stage. | — |
| 400 | Validation error (bad idea/constraints/Turnstile). | JSON schema below |
| 403 | Professional mode requested without a Pro-tier key. | JSON schema below |
| 429 | Rate limit exceeded (anon or key-scoped bucket). | JSON schema below |
| 503 | Upstream name-generation provider unavailable. | JSON schema below |

##### 400 body

_Validation error (bad idea/constraints/Turnstile)._

```json
{
  "type": "object",
  "properties": {
    "error": {
      "type": "object",
      "properties": {
        "code": {
          "type": "string"
        },
        "message": {
          "type": "string"
        }
      },
      "required": [
        "code",
        "message"
      ],
      "additionalProperties": false
    }
  },
  "required": [
    "error"
  ],
  "additionalProperties": false
}
```

##### 403 body

_Professional mode requested without a Pro-tier key._

```json
{
  "type": "object",
  "properties": {
    "error": {
      "type": "object",
      "properties": {
        "code": {
          "type": "string"
        },
        "message": {
          "type": "string"
        }
      },
      "required": [
        "code",
        "message"
      ],
      "additionalProperties": false
    }
  },
  "required": [
    "error"
  ],
  "additionalProperties": false
}
```

##### 429 body

_Rate limit exceeded (anon or key-scoped bucket)._

```json
{
  "type": "object",
  "properties": {
    "error": {
      "type": "object",
      "properties": {
        "code": {
          "type": "string"
        },
        "message": {
          "type": "string"
        }
      },
      "required": [
        "code",
        "message"
      ],
      "additionalProperties": false
    }
  },
  "required": [
    "error"
  ],
  "additionalProperties": false
}
```

##### 503 body

_Upstream name-generation provider unavailable._

```json
{
  "type": "object",
  "properties": {
    "error": {
      "type": "object",
      "properties": {
        "code": {
          "type": "string"
        },
        "message": {
          "type": "string"
        }
      },
      "required": [
        "code",
        "message"
      ],
      "additionalProperties": false
    }
  },
  "required": [
    "error"
  ],
  "additionalProperties": false
}
```

---

### `POST /api/check`

**Check availability for 1–100 fully-qualified domains**

Cache-first (spec §6) availability check. Per-domain results come from the active provider (registrar/rdap/hybrid) on cache misses; `available: null` means the provider was inconclusive (e.g. a TLD with no RDAP server) — never guess. Input order is preserved; invalid/duplicate names are dropped.

- **Auth:** Optional Bearer (Turnstile for anonymous)
- **Rate limit:** Anon: check bucket (per-IP). Pro: elevated key-scoped bucket.

#### Request body

Array of 1–100 fully-qualified domain names.

```json
{
  "type": "object",
  "properties": {
    "names": {
      "type": "array",
      "items": {
        "type": "string",
        "minLength": 1
      },
      "minItems": 1,
      "maxItems": 100
    }
  },
  "required": [
    "names"
  ],
  "additionalProperties": false
}
```

#### Responses

| Status | Description | Body |
| --- | --- | --- |
| 200 | Per-domain availability result, in input order. | JSON schema below |
| 400 | Validation error (no valid domain names). | JSON schema below |
| 429 | Rate limit exceeded. | JSON schema below |

##### 200 body

_Per-domain availability result, in input order._

```json
{
  "type": "object",
  "properties": {
    "results": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "domain": {
            "type": "string"
          },
          "available": {
            "type": [
              "boolean",
              "null"
            ]
          },
          "priceUsd": {
            "type": [
              "number",
              "null"
            ]
          },
          "checkedAt": {
            "type": "string"
          },
          "source": {
            "type": "string",
            "enum": [
              "registrar",
              "rdap",
              "whois"
            ]
          },
          "reason": {
            "type": [
              "string",
              "null"
            ]
          },
          "expiresAt": {
            "type": [
              "string",
              "null"
            ]
          }
        },
        "required": [
          "domain",
          "available",
          "priceUsd",
          "checkedAt"
        ],
        "additionalProperties": false
      }
    }
  },
  "required": [
    "results"
  ],
  "additionalProperties": false
}
```

##### 400 body

_Validation error (no valid domain names)._

```json
{
  "type": "object",
  "properties": {
    "error": {
      "type": "object",
      "properties": {
        "code": {
          "type": "string"
        },
        "message": {
          "type": "string"
        }
      },
      "required": [
        "code",
        "message"
      ],
      "additionalProperties": false
    }
  },
  "required": [
    "error"
  ],
  "additionalProperties": false
}
```

##### 429 body

_Rate limit exceeded._

```json
{
  "type": "object",
  "properties": {
    "error": {
      "type": "object",
      "properties": {
        "code": {
          "type": "string"
        },
        "message": {
          "type": "string"
        }
      },
      "required": [
        "code",
        "message"
      ],
      "additionalProperties": false
    }
  },
  "required": [
    "error"
  ],
  "additionalProperties": false
}
```

---

### `POST /api/rewrite`

**Refine a rough idea into a professional naming brief**

Focused "spark" pass that rewrites a rough naming brief into a sharper one. It intentionally runs NO availability, namespace, or web-footprint checks — those stay in `/api/suggest`. Use it to tighten the idea before generating candidates.

- **Auth:** Optional Bearer (Turnstile for anonymous)
- **Rate limit:** Shares the suggest bucket (per-IP / key-scoped).

#### Request body

The rough idea to refine (10–420 chars).

```json
{
  "type": "object",
  "properties": {
    "idea": {
      "type": "string",
      "minLength": 10,
      "maxLength": 420
    }
  },
  "required": [
    "idea"
  ],
  "additionalProperties": false
}
```

#### Responses

| Status | Description | Body |
| --- | --- | --- |
| 200 | The refined idea, ready to feed to /api/suggest. | JSON schema below |
| 400 | Validation error. | JSON schema below |
| 429 | Rate limit exceeded. | JSON schema below |
| 502 | Upstream name-generation provider failed. | JSON schema below |

##### 200 body

_The refined idea, ready to feed to /api/suggest._

```json
{
  "type": "object",
  "properties": {
    "idea": {
      "type": "string",
      "minLength": 10,
      "maxLength": 420
    }
  },
  "required": [
    "idea"
  ],
  "additionalProperties": false
}
```

##### 400 body

_Validation error._

```json
{
  "type": "object",
  "properties": {
    "error": {
      "type": "object",
      "properties": {
        "code": {
          "type": "string"
        },
        "message": {
          "type": "string"
        }
      },
      "required": [
        "code",
        "message"
      ],
      "additionalProperties": false
    }
  },
  "required": [
    "error"
  ],
  "additionalProperties": false
}
```

##### 429 body

_Rate limit exceeded._

```json
{
  "type": "object",
  "properties": {
    "error": {
      "type": "object",
      "properties": {
        "code": {
          "type": "string"
        },
        "message": {
          "type": "string"
        }
      },
      "required": [
        "code",
        "message"
      ],
      "additionalProperties": false
    }
  },
  "required": [
    "error"
  ],
  "additionalProperties": false
}
```

##### 502 body

_Upstream name-generation provider failed._

```json
{
  "type": "object",
  "properties": {
    "error": {
      "type": "object",
      "properties": {
        "code": {
          "type": "string"
        },
        "message": {
          "type": "string"
        }
      },
      "required": [
        "code",
        "message"
      ],
      "additionalProperties": false
    }
  },
  "required": [
    "error"
  ],
  "additionalProperties": false
}
```

---

## Enrichment

### `POST /api/namespace`

**Check a bare name across builder-namespace registries**

Resolves the source set via the ecosystem map (`sources[]` wins, then `ecosystem`, then the default set) and runs cache-first namespace probes (github, npm, pypi, docker, …). Per-source failures degrade to `unknown`; the route never 5xxs on a flaky upstream. A read-only `GITHUB_TOKEN` (when configured) lifts the GitHub probe from 60/h to 5000/h.

- **Auth:** Optional Bearer (Turnstile for anonymous)
- **Rate limit:** Anon: 30/hour/IP (§8b namespace bucket).

#### Request body

Bare name + optional ecosystem/sources selector.

```json
{
  "type": "object",
  "properties": {
    "name": {
      "type": "string",
      "minLength": 1,
      "maxLength": 64
    },
    "ecosystem": {
      "type": "string",
      "enum": [
        "python",
        "node",
        "rust",
        "go",
        "cli",
        "ai"
      ]
    },
    "sources": {
      "type": "array",
      "items": {
        "type": "string",
        "enum": [
          "github",
          "npm",
          "pypi",
          "crates",
          "docker",
          "gitlab",
          "rubygems",
          "nuget",
          "jsr",
          "homebrew",
          "huggingface",
          "bluesky"
        ]
      }
    }
  },
  "required": [
    "name"
  ],
  "additionalProperties": false
}
```

#### Responses

| Status | Description | Body |
| --- | --- | --- |
| 200 | Per-source availability for the requested name. | JSON schema below |
| 400 | Validation error. | JSON schema below |
| 429 | Rate limit exceeded (30/hour/IP anon). | JSON schema below |

##### 200 body

_Per-source availability for the requested name._

```json
{
  "type": "object",
  "properties": {
    "name": {
      "type": "string"
    },
    "namespaces": {
      "type": "object",
      "additionalProperties": {
        "type": "string",
        "enum": [
          "available",
          "taken",
          "unknown"
        ]
      },
      "propertyNames": {
        "enum": [
          "github",
          "npm",
          "pypi",
          "crates",
          "docker",
          "gitlab",
          "rubygems",
          "nuget",
          "jsr",
          "homebrew",
          "huggingface",
          "bluesky"
        ]
      }
    },
    "checkedAt": {
      "type": "string"
    }
  },
  "required": [
    "name",
    "namespaces",
    "checkedAt"
  ],
  "additionalProperties": false
}
```

##### 400 body

_Validation error._

```json
{
  "type": "object",
  "properties": {
    "error": {
      "type": "object",
      "properties": {
        "code": {
          "type": "string"
        },
        "message": {
          "type": "string"
        }
      },
      "required": [
        "code",
        "message"
      ],
      "additionalProperties": false
    }
  },
  "required": [
    "error"
  ],
  "additionalProperties": false
}
```

##### 429 body

_Rate limit exceeded (30/hour/IP anon)._

```json
{
  "type": "object",
  "properties": {
    "error": {
      "type": "object",
      "properties": {
        "code": {
          "type": "string"
        },
        "message": {
          "type": "string"
        }
      },
      "required": [
        "code",
        "message"
      ],
      "additionalProperties": false
    }
  },
  "required": [
    "error"
  ],
  "additionalProperties": false
}
```

---

### `POST /api/deepcheck`

**On-demand live web search for one name (Pro-only)**

Single-name, user-triggered wider-web screen: a Brave SERP search followed by an AI review that classifies the footprint (`clear | light | moderate | strong`). `web` is `null` when `BRAVE_API_KEY` is unset or Brave errors. This is the same web-analysis pass that professional-mode `/api/suggest` runs internally, exposed for one name on demand.

- **Auth:** **Pro required** — Pro-tier Bearer key (anon/free: 403)
- **Rate limit:** Pro: deepcheck bucket. Anon/free callers are 403'd before any paid call.

#### Request body

A single bare name to deep-check.

```json
{
  "type": "object",
  "properties": {
    "name": {
      "type": "string",
      "minLength": 1,
      "maxLength": 64
    }
  },
  "required": [
    "name"
  ],
  "additionalProperties": false
}
```

#### Responses

| Status | Description | Body |
| --- | --- | --- |
| 200 | Name + web footprint. `web` is null when Brave is unavailable upstream. | JSON schema below |
| 400 | Validation error. | JSON schema below |
| 403 | Pro tier required (anon/free denied before any paid call). | JSON schema below |
| 429 | Rate limit exceeded. | JSON schema below |

##### 200 body

_Name + web footprint. `web` is null when Brave is unavailable upstream._

```json
{
  "type": "object",
  "properties": {
    "name": {
      "type": "string"
    },
    "web": {
      "anyOf": [
        {
          "type": "object",
          "properties": {
            "resultCount": {
              "type": "integer"
            },
            "results": {
              "type": "array",
              "items": {
                "type": "object",
                "properties": {
                  "title": {
                    "type": "string"
                  },
                  "url": {
                    "type": "string",
                    "format": "uri"
                  },
                  "description": {
                    "type": "string"
                  },
                  "host": {
                    "type": "string"
                  },
                  "nameMatch": {
                    "type": "boolean"
                  },
                  "relevance": {
                    "type": "string",
                    "enum": [
                      "direct",
                      "related",
                      "incidental"
                    ]
                  },
                  "relevanceReason": {
                    "type": "string"
                  }
                },
                "required": [
                  "title",
                  "url",
                  "description"
                ],
                "additionalProperties": false
              }
            },
            "analysis": {
              "type": "object",
              "properties": {
                "level": {
                  "type": "string",
                  "enum": [
                    "clear",
                    "light",
                    "moderate",
                    "strong"
                  ]
                },
                "exactMatchCount": {
                  "type": "integer",
                  "minimum": 0
                },
                "distinctHostCount": {
                  "type": "integer",
                  "minimum": 0
                },
                "summary": {
                  "type": "string"
                },
                "findings": {
                  "type": "array",
                  "items": {
                    "type": "string"
                  },
                  "maxItems": 3
                },
                "source": {
                  "type": "string",
                  "enum": [
                    "ai",
                    "heuristic"
                  ]
                }
              },
              "required": [
                "level",
                "exactMatchCount",
                "distinctHostCount"
              ],
              "additionalProperties": false
            }
          },
          "required": [
            "resultCount",
            "results"
          ],
          "additionalProperties": false
        },
        {
          "type": "null"
        }
      ]
    }
  },
  "required": [
    "name",
    "web"
  ],
  "additionalProperties": false
}
```

##### 400 body

_Validation error._

```json
{
  "type": "object",
  "properties": {
    "error": {
      "type": "object",
      "properties": {
        "code": {
          "type": "string"
        },
        "message": {
          "type": "string"
        }
      },
      "required": [
        "code",
        "message"
      ],
      "additionalProperties": false
    }
  },
  "required": [
    "error"
  ],
  "additionalProperties": false
}
```

##### 403 body

_Pro tier required (anon/free denied before any paid call)._

```json
{
  "type": "object",
  "properties": {
    "error": {
      "type": "object",
      "properties": {
        "code": {
          "type": "string"
        },
        "message": {
          "type": "string"
        }
      },
      "required": [
        "code",
        "message"
      ],
      "additionalProperties": false
    }
  },
  "required": [
    "error"
  ],
  "additionalProperties": false
}
```

##### 429 body

_Rate limit exceeded._

```json
{
  "type": "object",
  "properties": {
    "error": {
      "type": "object",
      "properties": {
        "code": {
          "type": "string"
        },
        "message": {
          "type": "string"
        }
      },
      "required": [
        "code",
        "message"
      ],
      "additionalProperties": false
    }
  },
  "required": [
    "error"
  ],
  "additionalProperties": false
}
```

---

## Watchlist

### `GET /api/watchlist`

**List the caller's watched domains**

Returns every watchlist row owned by the verified caller, newest first. Anonymous callers get 401 — watchlists are identity-required (there is no useful anonymous behavior).

- **Auth:** **Required** — Bearer `sk_live_<32hex>` (anonymous: 401)

#### Responses

| Status | Description | Body |
| --- | --- | --- |
| 200 | Watchlist rows owned by the caller. | JSON schema below |
| 401 | No verified API key (watchlists are identity-required). | JSON schema below |

##### 200 body

_Watchlist rows owned by the caller._

```json
{
  "type": "object",
  "properties": {
    "items": {
      "type": "array",
      "items": {
        "type": "object",
        "properties": {
          "id": {
            "type": "string"
          },
          "domain": {
            "type": "string"
          },
          "status": {
            "type": "string",
            "enum": [
              "watching",
              "available_notified",
              "expired"
            ]
          },
          "lastCheckedAt": {
            "type": [
              "string",
              "null"
            ]
          },
          "notifiedAt": {
            "type": [
              "string",
              "null"
            ]
          },
          "createdAt": {
            "type": "string"
          },
          "expiresAt": {
            "type": [
              "string",
              "null"
            ]
          }
        },
        "required": [
          "id",
          "domain",
          "status",
          "lastCheckedAt",
          "notifiedAt",
          "createdAt"
        ],
        "additionalProperties": false
      }
    }
  },
  "required": [
    "items"
  ],
  "additionalProperties": false
}
```

##### 401 body

_No verified API key (watchlists are identity-required)._

```json
{
  "type": "object",
  "properties": {
    "error": {
      "type": "object",
      "properties": {
        "code": {
          "type": "string"
        },
        "message": {
          "type": "string"
        }
      },
      "required": [
        "code",
        "message"
      ],
      "additionalProperties": false
    }
  },
  "required": [
    "error"
  ],
  "additionalProperties": false
}
```

---

### `POST /api/watchlist`

**Add a domain to the caller's watchlist**

Creates a watch for the verified caller. Idempotent on the (user, domain) pair — re-POSTing the same domain returns the existing row. The 6h cron re-checks availability and emails the owner on a taken-to-available transition (status moves to `available_notified`). Hard cap of 50 active watches per user.

- **Auth:** **Required** — Bearer `sk_live_<32hex>` (anonymous: 401)
- **Rate limit:** Anon/free: 30/h. Pro: 200/h. Per-user row cap of 50 watches.

#### Request body

The fully-qualified domain to watch.

```json
{
  "type": "object",
  "properties": {
    "domain": {
      "type": "string",
      "minLength": 3,
      "maxLength": 253
    }
  },
  "required": [
    "domain"
  ],
  "additionalProperties": false
}
```

#### Responses

| Status | Description | Body |
| --- | --- | --- |
| 201 | Newly created watch (or the existing row on idempotent re-POST). | JSON schema below |
| 400 | Validation error (malformed domain). | JSON schema below |
| 401 | No verified API key. | JSON schema below |
| 422 | Watchlist full (50/watch cap) — delete one first. | JSON schema below |
| 429 | Rate limit exceeded. | JSON schema below |

##### 201 body

_Newly created watch (or the existing row on idempotent re-POST)._

```json
{
  "type": "object",
  "properties": {
    "item": {
      "type": "object",
      "properties": {
        "id": {
          "type": "string"
        },
        "domain": {
          "type": "string"
        },
        "status": {
          "type": "string",
          "enum": [
            "watching",
            "available_notified",
            "expired"
          ]
        },
        "lastCheckedAt": {
          "type": [
            "string",
            "null"
          ]
        },
        "notifiedAt": {
          "type": [
            "string",
            "null"
          ]
        },
        "createdAt": {
          "type": "string"
        },
        "expiresAt": {
          "type": [
            "string",
            "null"
          ]
        }
      },
      "required": [
        "id",
        "domain",
        "status",
        "lastCheckedAt",
        "notifiedAt",
        "createdAt"
      ],
      "additionalProperties": false
    }
  },
  "required": [
    "item"
  ],
  "additionalProperties": false
}
```

##### 400 body

_Validation error (malformed domain)._

```json
{
  "type": "object",
  "properties": {
    "error": {
      "type": "object",
      "properties": {
        "code": {
          "type": "string"
        },
        "message": {
          "type": "string"
        }
      },
      "required": [
        "code",
        "message"
      ],
      "additionalProperties": false
    }
  },
  "required": [
    "error"
  ],
  "additionalProperties": false
}
```

##### 401 body

_No verified API key._

```json
{
  "type": "object",
  "properties": {
    "error": {
      "type": "object",
      "properties": {
        "code": {
          "type": "string"
        },
        "message": {
          "type": "string"
        }
      },
      "required": [
        "code",
        "message"
      ],
      "additionalProperties": false
    }
  },
  "required": [
    "error"
  ],
  "additionalProperties": false
}
```

##### 422 body

_Watchlist full (50/watch cap) — delete one first._

```json
{
  "type": "object",
  "properties": {
    "error": {
      "type": "object",
      "properties": {
        "code": {
          "type": "string"
        },
        "message": {
          "type": "string"
        }
      },
      "required": [
        "code",
        "message"
      ],
      "additionalProperties": false
    }
  },
  "required": [
    "error"
  ],
  "additionalProperties": false
}
```

##### 429 body

_Rate limit exceeded._

```json
{
  "type": "object",
  "properties": {
    "error": {
      "type": "object",
      "properties": {
        "code": {
          "type": "string"
        },
        "message": {
          "type": "string"
        }
      },
      "required": [
        "code",
        "message"
      ],
      "additionalProperties": false
    }
  },
  "required": [
    "error"
  ],
  "additionalProperties": false
}
```

---

### `DELETE /api/watchlist/{id}`

**Remove a domain from the caller's watchlist**

Owner-scoped deletion. A row that does not exist OR belongs to another user both surface as 404 — the SQL `WHERE user_id = ?` makes the distinction invisible so a leaked id is not an oracle.

- **Auth:** **Required** — Bearer `sk_live_<32hex>` (anonymous: 401)

#### Responses

| Status | Description | Body |
| --- | --- | --- |
| 200 | Deleted. | JSON schema below |
| 401 | No verified API key. | JSON schema below |
| 404 | No such watchlist id for this caller. | JSON schema below |

##### 200 body

_Deleted._

```json
{
  "type": "object",
  "properties": {
    "deleted": {
      "type": "boolean",
      "const": true
    }
  },
  "required": [
    "deleted"
  ],
  "additionalProperties": false
}
```

##### 401 body

_No verified API key._

```json
{
  "type": "object",
  "properties": {
    "error": {
      "type": "object",
      "properties": {
        "code": {
          "type": "string"
        },
        "message": {
          "type": "string"
        }
      },
      "required": [
        "code",
        "message"
      ],
      "additionalProperties": false
    }
  },
  "required": [
    "error"
  ],
  "additionalProperties": false
}
```

##### 404 body

_No such watchlist id for this caller._

```json
{
  "type": "object",
  "properties": {
    "error": {
      "type": "object",
      "properties": {
        "code": {
          "type": "string"
        },
        "message": {
          "type": "string"
        }
      },
      "required": [
        "code",
        "message"
      ],
      "additionalProperties": false
    }
  },
  "required": [
    "error"
  ],
  "additionalProperties": false
}
```

---

## MCP — `/mcp` Streamable HTTP

The API worker also exposes a **Streamable HTTP** MCP server (`JSON-RPC 2.0`) at `/mcp` for MCP-compatible clients (Inspector, Claude Code, Cursor). It drives the SAME domain pipelines the HTTP API exposes as authenticated tool calls. See [`apps/api/mcp/README.md`](../apps/api/mcp/README.md) for the full Inspector + Claude Code setup.

- **Auth:** **Required** — `Authorization: Bearer sk_live_<32hex>` on every POST. Anonymous callers are 401'd at the transport gate before the McpAgent runs (there is no useful anonymous MCP behavior).
- **Transport:** Streamable HTTP. After `initialize`, every subsequent POST MUST carry the returned `mcp-session-id` header.
- **Each tool** returns its route's JSON body verbatim as a single text content block; a Pro-required `403` or rate-limit `429` surfaces to the agent exactly as it would to an HTTP client.

#### Tools

| Tool | Wraps | Description |
| --- | --- | --- |
| `suggest_domains` | `POST /api/suggest` | Generate ranked domain name candidates for an idea (explore mode by default; professional mode requires a Pro API key). Optional `direction` (one short phrase) steers the theme/tone of generation — write concrete, feature-focused briefs; avoid theme words the idea does not mean. Returns one row per unique name with a ranked tlds[] array, scores, enrichment badges, and an advisory verdict. |
| `check_availability` | `POST /api/check` | Check whether one or more fully-qualified domain names are available to register. Returns per-domain availability, price, source, and reason. |
| `check_namespace` | `POST /api/namespace` | Check whether a bare name is already taken across builder-namespace registries (github, npm, pypi, docker, ...). Returns per-source availability. |
| `watch_domain` | `POST /api/watchlist` | Add a domain to the authenticated caller's watchlist. The 6h cron re-checks availability and emails the owner on a taken-to-available transition. |
| `generate_logo` | `POST /api/logo` | Generate monochrome vector logo candidates (Recraft AI) for a brand name. Returns distinct concepts as SVG text (monogram, abstract symbol, geometric mark): up to 3 per call for free callers (shared daily budget), up to 6 with a Pro key, which also gets higher rate limits. |
| `derive_brand_kit` | `POST /api/brand-kit` | Derive a tailored brand kit (palette/typography/voice/tagline/positioning) for a name via the Kimi LLM. Set fast=true for 2 palette directions (~2x faster — use when the calling client has tight read timeouts); default is 8 directions. Optionally pass a selected markSvg to also get deterministic SVG exports (recolored mark, mono, inverse, favicon). Returns tokens.css/json + brand.md. |

Tool **input schemas** are committed as JSON Schema snapshots in [`apps/api/mcp/snapshots/`](../apps/api/mcp/snapshots/) (regenerate with `pnpm test:mcp-snapshots`). Each tool's OUTPUT is the wrapped route's response body — see that route's response schema above.

---

## Schemas

### ApiError

The shared error envelope returned by every non-2xx response.

```json
{
  "type": "object",
  "properties": {
    "error": {
      "type": "object",
      "properties": {
        "code": {
          "type": "string"
        },
        "message": {
          "type": "string"
        }
      },
      "required": [
        "code",
        "message"
      ],
      "additionalProperties": false
    }
  },
  "required": [
    "error"
  ],
  "additionalProperties": false
}
```

---

_Generated by `pnpm docs:api` from `packages/schemas` + `apps/api/src/docs/routes.ts`._
