import {
  CLASSIFICATION_SCHEMA_VERSION,
  DETERMINISTIC_ENGINE_VERSION,
  diagnosisExpected,
  type FaultClassification,
} from "./fault-categorizer";
import { TAXONOMY_VERSION, rootCauseSubtypeAllowed, taxonomyRegistry } from "./fault-taxonomy";

function invariant(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`Ungültige Fault-Klassifikation: ${message}`);
}

export function validateFaultClassification(
  classification: FaultClassification,
): FaultClassification {
  invariant(
    classification.schemaVersion === CLASSIFICATION_SCHEMA_VERSION,
    `unbekannte Schemaversion ${classification.schemaVersion}`,
  );
  invariant(
    classification.taxonomyVersion === TAXONOMY_VERSION,
    `unbekannte Taxonomieversion ${classification.taxonomyVersion}`,
  );
  invariant(
    classification.engine.kind === "deterministic" &&
      classification.engine.version === DETERMINISTIC_ENGINE_VERSION,
    "unbekannte Engine",
  );
  invariant(
    taxonomyRegistry.validity.includes(classification.validity.code),
    `unbekannter Evaluationscode ${classification.validity.code}`,
  );
  invariant(
    taxonomyRegistry.outcomes.includes(classification.outcome.code),
    `unbekannter Outcomecode ${classification.outcome.code}`,
  );

  const observationIds = new Set(
    classification.evidence.observations.map((observation) => observation.observationId),
  );
  invariant(
    observationIds.size === classification.evidence.observations.length,
    "Observation-IDs sind nicht eindeutig",
  );
  const faultIds = new Set(classification.faults.map((fault) => fault.faultId));
  invariant(faultIds.size === classification.faults.length, "Fault-IDs sind nicht eindeutig");

  for (const fault of classification.faults) {
    invariant(
      Object.prototype.hasOwnProperty.call(taxonomyRegistry.rootCauses, fault.family),
      `unbekannte Root-Cause-Familie ${fault.family}`,
    );
    if (fault.subtype) {
      invariant(
        rootCauseSubtypeAllowed(fault.family, fault.subtype),
        `Subtyp ${fault.subtype} ist für ${fault.family} nicht zulässig`,
      );
    }
    invariant(fault.evidence.length > 0, `Fault ${fault.faultId} besitzt keine Evidenz`);
    invariant(
      fault.evidence.some((item) => (item.observationIds?.length ?? 0) > 0),
      `Fault ${fault.faultId} erklärt keine Observation`,
    );
    for (const evidence of fault.evidence) {
      for (const observationId of evidence.observationIds ?? []) {
        invariant(
          observationIds.has(observationId),
          `unbekannte Evidence-Referenz ${observationId}`,
        );
      }
    }
  }

  invariant(
    classification.validity.code === "EVALUATION_VALID" || classification.faults.length === 0,
    "Faults dürfen nur einem gültigen Kandidatenergebnis zugeordnet werden",
  );
  invariant(
    !["OUTCOME_PASS", "OUTCOME_NOT_EVALUABLE"].includes(classification.outcome.code) ||
      classification.faults.length === 0,
    "ein grüner oder nicht auswertbarer Lauf darf keine Fault besitzen",
  );

  const expectsDiagnosis = diagnosisExpected(classification);
  if (classification.nextStages.llmRootCause.status === "AVAILABLE") {
    invariant(
      expectsDiagnosis && Boolean(classification.nextStages.llmRootCause.requestId),
      "optionale LLM-Stufe ist nur bei offenen Observations zulässig",
    );
  } else {
    invariant(
      !expectsDiagnosis && !classification.nextStages.llmRootCause.requestId,
      "nicht anwendbare LLM-Stufe ist inkonsistent",
    );
  }

  return classification;
}
