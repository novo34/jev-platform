// Versioned copy of the Foundation JSON Schemas of the execution plan, adaptive
// workflow and context contracts (PLT-041).
// Origin: repository novo34/base-skills_klever, files schemas/<name>.schema.json,
// commit 73f6618.
// Do not edit by hand: change Foundation first and copy again. The test
// schemas.test.ts pins the SHA-256 of each copy and, when a Foundation checkout
// is available (JEV_FOUNDATION_DIR or a sibling base-skills_klever directory),
// compares them with the source to detect divergence.

export const EXECUTION_BLUEPRINT_SCHEMA = {
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://klever.local/schemas/execution-blueprint.schema.json",
  "title": "JEV Execution Blueprint",
  "type": "object",
  "required": [
    "blueprint_id",
    "task_id",
    "revision",
    "objective",
    "source_requirements",
    "constraints",
    "assumptions",
    "steps",
    "parallel_groups",
    "required_capabilities",
    "required_evidence",
    "rollback_strategy",
    "completion_criteria"
  ],
  "properties": {
    "blueprint_id": {
      "type": "string",
      "minLength": 1
    },
    "task_id": {
      "type": "string",
      "minLength": 1
    },
    "revision": {
      "type": "integer",
      "minimum": 1
    },
    "objective": {
      "type": "string",
      "minLength": 1
    },
    "source_requirements": {
      "type": "array",
      "items": {
        "type": "string"
      },
      "uniqueItems": true
    },
    "constraints": {
      "type": "array",
      "items": {
        "type": "string"
      }
    },
    "assumptions": {
      "type": "array",
      "items": {
        "type": "string"
      }
    },
    "steps": {
      "type": "array",
      "minItems": 1,
      "items": {
        "type": "object",
        "required": [
          "step_id",
          "objective",
          "inputs",
          "outputs",
          "dependencies",
          "affected_resources",
          "capabilities",
          "evidence_required",
          "exit_criteria"
        ],
        "properties": {
          "step_id": {
            "type": "string",
            "minLength": 1
          },
          "objective": {
            "type": "string",
            "minLength": 1
          },
          "inputs": {
            "type": "array",
            "items": {
              "type": "string"
            }
          },
          "outputs": {
            "type": "array",
            "items": {
              "type": "string"
            }
          },
          "dependencies": {
            "type": "array",
            "items": {
              "type": "string"
            },
            "uniqueItems": true
          },
          "affected_resources": {
            "type": "array",
            "items": {
              "type": "string"
            },
            "uniqueItems": true
          },
          "capabilities": {
            "type": "array",
            "items": {
              "type": "string"
            },
            "uniqueItems": true
          },
          "evidence_required": {
            "type": "array",
            "items": {
              "type": "string"
            }
          },
          "exit_criteria": {
            "type": "array",
            "minItems": 1,
            "items": {
              "type": "string"
            }
          }
        },
        "additionalProperties": false
      }
    },
    "parallel_groups": {
      "type": "array",
      "items": {
        "type": "array",
        "minItems": 2,
        "uniqueItems": true,
        "items": {
          "type": "string"
        }
      }
    },
    "required_capabilities": {
      "type": "array",
      "items": {
        "type": "string"
      },
      "uniqueItems": true
    },
    "required_evidence": {
      "type": "array",
      "items": {
        "type": "string"
      }
    },
    "rollback_strategy": {
      "type": "string",
      "minLength": 1
    },
    "completion_criteria": {
      "type": "array",
      "minItems": 1,
      "items": {
        "type": "string"
      }
    }
  },
  "additionalProperties": false
} as const;

export const PLAN_REVISION_SCHEMA = {
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://klever.local/schemas/plan-revision.schema.json",
  "title": "JEV Plan Revision",
  "type": "object",
  "required": [
    "revision_id",
    "blueprint_id",
    "from_revision",
    "to_revision",
    "actor",
    "reason",
    "evidence",
    "operations",
    "dependency_impact",
    "risk_impact",
    "budget_impact"
  ],
  "properties": {
    "revision_id": {
      "type": "string",
      "minLength": 1
    },
    "blueprint_id": {
      "type": "string",
      "minLength": 1
    },
    "from_revision": {
      "type": "integer",
      "minimum": 1
    },
    "to_revision": {
      "type": "integer",
      "minimum": 2
    },
    "actor": {
      "type": "string",
      "minLength": 1
    },
    "reason": {
      "type": "string",
      "minLength": 1
    },
    "evidence": {
      "type": "array",
      "items": {
        "type": "string"
      }
    },
    "operations": {
      "type": "array",
      "minItems": 1,
      "items": {
        "type": "object",
        "required": [
          "operation",
          "step_id"
        ],
        "properties": {
          "operation": {
            "enum": [
              "INSERT",
              "SPLIT",
              "REORDER",
              "BLOCK",
              "REPLACE",
              "REMOVE"
            ]
          },
          "step_id": {
            "type": "string",
            "minLength": 1
          },
          "replacement_step_ids": {
            "type": "array",
            "items": {
              "type": "string"
            },
            "uniqueItems": true
          },
          "details": {
            "type": "string"
          }
        },
        "additionalProperties": false
      }
    },
    "dependency_impact": {
      "type": "array",
      "items": {
        "type": "string"
      }
    },
    "risk_impact": {
      "type": "string",
      "minLength": 1
    },
    "budget_impact": {
      "type": "string",
      "minLength": 1
    }
  },
  "additionalProperties": false
} as const;

export const ADAPTIVE_WORKFLOW_SCHEMA = {
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://klever.local/schemas/adaptive-workflow.schema.json",
  "title": "JEV Adaptive Workflow",
  "type": "object",
  "required": [
    "workflow_id",
    "task_id",
    "intent_depth",
    "risk",
    "change_radius",
    "capabilities",
    "steps",
    "gates",
    "evidence_requirements",
    "budget_class"
  ],
  "properties": {
    "workflow_id": {
      "type": "string",
      "minLength": 1
    },
    "task_id": {
      "type": "string",
      "minLength": 1
    },
    "intent_depth": {
      "enum": [
        "L0",
        "L1",
        "L2",
        "L3",
        "L4"
      ]
    },
    "risk": {
      "enum": [
        "R0",
        "R1",
        "R2",
        "R3",
        "R4"
      ]
    },
    "change_radius": {
      "enum": [
        "LOCAL",
        "COMPONENT",
        "CROSS_LAYER",
        "ARCHITECTURAL",
        "PRODUCT"
      ]
    },
    "capabilities": {
      "type": "array",
      "items": {
        "type": "string"
      },
      "uniqueItems": true
    },
    "steps": {
      "type": "array",
      "minItems": 1,
      "items": {
        "type": "string"
      }
    },
    "gates": {
      "type": "array",
      "items": {
        "type": "string"
      },
      "uniqueItems": true
    },
    "evidence_requirements": {
      "type": "array",
      "items": {
        "type": "string"
      }
    },
    "budget_class": {
      "enum": [
        "LIGHT",
        "STANDARD",
        "DEEP",
        "CRITICAL"
      ]
    }
  },
  "additionalProperties": false
} as const;

export const CONTEXT_PACK_SCHEMA = {
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://klever.local/schemas/context-pack.schema.json",
  "title": "JEV Context Pack",
  "type": "object",
  "required": [
    "task_id",
    "required",
    "useful",
    "optional",
    "excluded",
    "provenance",
    "token_or_size_budget",
    "missing_required",
    "truncation_decisions",
    "freshness"
  ],
  "properties": {
    "task_id": {
      "type": "string",
      "minLength": 1
    },
    "required": {
      "type": "array",
      "items": {
        "type": "string"
      }
    },
    "useful": {
      "type": "array",
      "items": {
        "type": "string"
      }
    },
    "optional": {
      "type": "array",
      "items": {
        "type": "string"
      }
    },
    "excluded": {
      "type": "array",
      "items": {
        "type": "string"
      }
    },
    "provenance": {
      "type": "array",
      "items": {
        "type": "object",
        "required": [
          "item",
          "source"
        ],
        "properties": {
          "item": {
            "type": "string"
          },
          "source": {
            "type": "string"
          }
        },
        "additionalProperties": false
      }
    },
    "token_or_size_budget": {
      "type": "integer",
      "minimum": 1
    },
    "missing_required": {
      "type": "array",
      "items": {
        "type": "string"
      }
    },
    "truncation_decisions": {
      "type": "array",
      "items": {
        "type": "string"
      }
    },
    "freshness": {
      "type": "string",
      "minLength": 1
    }
  },
  "additionalProperties": false
} as const;

export const CONTEXT_RETRIEVAL_PLAN_SCHEMA = {
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://klever.local/schemas/context-retrieval-plan.schema.json",
  "title": "JEV Context Retrieval Plan",
  "type": "object",
  "required": [
    "task_id",
    "budget",
    "max_iterations",
    "required_queries",
    "optional_queries",
    "stop_when"
  ],
  "properties": {
    "task_id": {
      "type": "string",
      "minLength": 1
    },
    "budget": {
      "type": "integer",
      "minimum": 1
    },
    "max_iterations": {
      "type": "integer",
      "minimum": 1,
      "maximum": 8
    },
    "required_queries": {
      "type": "array",
      "items": {
        "type": "string"
      }
    },
    "optional_queries": {
      "type": "array",
      "items": {
        "type": "string"
      }
    },
    "stop_when": {
      "type": "array",
      "minItems": 1,
      "items": {
        "type": "string"
      }
    }
  },
  "additionalProperties": false
} as const;

export const EXECUTION_STEP_HANDOFF_SCHEMA = {
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://klever.local/schemas/execution-step-handoff.schema.json",
  "title": "JEV Execution Step Handoff",
  "type": "object",
  "required": [
    "handoff_id",
    "task_id",
    "blueprint_id",
    "blueprint_revision",
    "step_id",
    "agent_role",
    "context_pack_ref",
    "objective",
    "inputs",
    "expected_outputs",
    "evidence_required",
    "exit_criteria"
  ],
  "properties": {
    "handoff_id": {
      "type": "string",
      "minLength": 1
    },
    "task_id": {
      "type": "string",
      "minLength": 1
    },
    "blueprint_id": {
      "type": "string",
      "minLength": 1
    },
    "blueprint_revision": {
      "type": "integer",
      "minimum": 1
    },
    "step_id": {
      "type": "string",
      "minLength": 1
    },
    "agent_role": {
      "type": "string",
      "minLength": 1
    },
    "context_pack_ref": {
      "type": "string",
      "minLength": 1
    },
    "objective": {
      "type": "string",
      "minLength": 1
    },
    "inputs": {
      "type": "array",
      "items": {
        "type": "string"
      }
    },
    "expected_outputs": {
      "type": "array",
      "items": {
        "type": "string"
      }
    },
    "evidence_required": {
      "type": "array",
      "items": {
        "type": "string"
      }
    },
    "exit_criteria": {
      "type": "array",
      "minItems": 1,
      "items": {
        "type": "string"
      }
    },
    "authorized_resources": {
      "type": "array",
      "items": {
        "type": "string"
      },
      "uniqueItems": true
    }
  },
  "additionalProperties": false
} as const;
// PLT-042 copies, commit 7bdaed7.

export const CAPABILITY_COMPOSITION_SCHEMA = {
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://klever.local/schemas/capability-composition.schema.json",
  "title": "JEV Capability Composition",
  "type": "object",
  "required": [
    "task_id",
    "role",
    "requested_capabilities",
    "granted_capabilities",
    "denied_capabilities",
    "permission_ceiling",
    "rationale"
  ],
  "properties": {
    "task_id": {
      "type": "string",
      "minLength": 1
    },
    "role": {
      "type": "string",
      "minLength": 1
    },
    "requested_capabilities": {
      "type": "array",
      "items": {
        "type": "string"
      },
      "uniqueItems": true
    },
    "granted_capabilities": {
      "type": "array",
      "items": {
        "type": "string"
      },
      "uniqueItems": true
    },
    "denied_capabilities": {
      "type": "array",
      "items": {
        "type": "string"
      },
      "uniqueItems": true
    },
    "permission_ceiling": {
      "type": "array",
      "items": {
        "type": "string"
      },
      "uniqueItems": true
    },
    "rationale": {
      "type": "array",
      "items": {
        "type": "string"
      }
    }
  },
  "additionalProperties": false
} as const;

export const HARNESS_CONTRACT_SCHEMA = {
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://klever.local/schemas/harness-capability-contract.schema.json",
  "title": "JEV Harness Capability Contract",
  "type": "object",
  "required": [
    "harness",
    "version",
    "capabilities",
    "limitations",
    "supports_browser",
    "supports_tools",
    "supports_structured_output"
  ],
  "properties": {
    "harness": {
      "type": "string",
      "minLength": 1
    },
    "version": {
      "type": "string",
      "minLength": 1
    },
    "capabilities": {
      "type": "array",
      "items": {
        "type": "string"
      },
      "uniqueItems": true
    },
    "limitations": {
      "type": "array",
      "items": {
        "type": "string"
      }
    },
    "supports_browser": {
      "type": "boolean"
    },
    "supports_tools": {
      "type": "boolean"
    },
    "supports_structured_output": {
      "type": "boolean"
    }
  },
  "additionalProperties": false
} as const;
