// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Manifest-default fill for omitted fields (issue #62).
 *
 * The calculator PAGE pre-fills a template's dropdowns from the manifest
 * before it computes anything, so a config that omits one still prices on
 * the page. The saved-blob path had no equivalent step: wrapValues() writes
 * only the keys the caller supplied, so an omitted dropdown never reached
 * calculationComponents and the pricing engine had nothing to resolve a
 * rate card against. dynamoDbOnDemand without `selectTableClass` and
 * awsEtlJobsAndDevelopmentEndpoints without `glueVersionSparkJobs` both
 * rendered the whole line at $0.00.
 *
 * Three rules keep this from becoming a blunt "fill everything":
 *
 *   1. Only the RESOLVED template is walked. extractInputFields() dedups
 *      by id:type and keeps only the first template a field appeared in,
 *      so its templateId is wrong for multi-template services; reading
 *      defaults off it would write another template's fields.
 *   2. Only dropdowns whose default is one of their own declared option
 *      ids, plus non-dropdown fields the manifest marks
 *      validations.required whose default is zero. defaultDropDownItem
 *      often holds a label rather than an id ("Yes" against options
 *      1/0), and a non-zero numeric default buys something the caller
 *      never asked for, so both are filtered out.
 *   3. displayIf-gated fields are filled only when the gate is open under
 *      the filled defaults. AWS Glue's worker-architecture dropdowns are
 *      gated on a glue-version option id that is not the glue version's
 *      own default, so they stay hidden and unwritten.
 *
 * The caller must apply this AFTER template inference. Injecting these
 * fields into the config beforehand would change which template
 * _inferTemplateId() scores highest — exactly the failure the Cognito
 * catalog trap warns about, where Lite-tier fields in an Essentials
 * config tie the scoring and fall back to Lite's free tier at $0.
 */

const { findTemplate, evalDisplayIf } = require('../lint/can-rehydrate');

function isDisabled(component) {
  return component.isDisabled === true || component.isDisabled === 'true';
}

function declaredDefault(component) {
  if (component.defaultDropDownItem !== undefined) return component.defaultDropDownItem;
  if (component.defaultValue !== undefined) return component.defaultValue;
  return undefined;
}

function isDropdown(component) {
  return component.subType === 'dropdown' || component.type === 'dropdown';
}

function isRequired(component) {
  return Boolean(component.validations && component.validations.required);
}

// `defaultDropDownItem` frequently holds a LABEL rather than an option id.
// amazonRDSPostgreSQLDB's createRDSProxy, DatabaseInsightsSelected and
// addRDSExtendedSupport each declare options [{id:"1",label:"Yes"},
// {id:"0",label:"No"}] with a default of "Yes", and retentionPeriod's "Yes"
// matches none of its 25 labels either. Writing those strings would put an
// invalid option id in the saved blob AND switch on cost-bearing features
// nobody chose, so a declared default only counts when the component's own
// option list vouches for it. A dropdown that declares no options has
// nothing to validate against and is taken at face value.
function defaultIsSelectable(component, value) {
  if (!Array.isArray(component.options) || component.options.length === 0) return true;
  return component.options.some(o => o && o.id !== undefined && String(o.id) === String(value));
}

// Only a zero default is provably cost-neutral to write. A non-zero one
// buys something: amazonRDSForSQLServer's volumeStorageAmount defaults to
// 100 GB, amazonElasticBlockStore's utilizationPercent to 50,
// amazonFSxForLustre's percentDataCompressionSavings to 50. The caller
// must opt into those explicitly. This is the same line the
// column-form-default-trap lint predicate already draws for composite
// tables, where a zero count row makes absence harmless.
function isCostNeutralDefault(value) {
  return Number(value) === 0;
}

// Composite tables are deliberately excluded: auto-filling an instance
// matrix is what the column-form-default-trap lint predicate exists to
// refuse, since its row defaults carry node counts and instance types the
// caller never authorized.
function isComposite(component) {
  return component.subType === 'columnFormIPM' || component.type === 'columnFormIPM';
}

function collectInputComponents(template) {
  const byId = new Map();
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { for (const item of node) walk(item); return; }
    if (node.type === 'input' && typeof node.id === 'string' && !byId.has(node.id)) {
      byId.set(node.id, node);
    }
    for (const value of Object.values(node)) {
      if (value && typeof value === 'object') walk(value);
    }
  };
  walk(template);
  return byId;
}

/**
 * Work out which template defaults a config is missing.
 *
 * @param {object} definition  the service definition (PCT)
 * @param {string} estimateFor the RESOLVED template id
 * @param {object} config      the caller's config (agent-shaped)
 * @returns {object} { [fieldId]: defaultValue } — only fields to add
 */
function collectTemplateDefaults(definition, estimateFor, config) {
  if (!definition || !estimateFor) return {};
  const template = findTemplate(definition, estimateFor);
  if (!template) return {};

  const cfg = config || {};
  const components = collectInputComponents(template);

  // Every declared default in this template, so a gate that references a
  // field the caller omitted still resolves against what the page would
  // have shown rather than reading as undecidable.
  const defaultsById = new Map();
  for (const [id, component] of components) {
    const value = declaredDefault(component);
    if (value !== undefined) defaultsById.set(id, value);
  }
  const getComponentDefault = (id) => defaultsById.get(id);

  const fills = {};
  for (const [id, component] of components) {
    if (id in cfg) continue;
    if (isDisabled(component) || isComposite(component)) continue;
    const value = declaredDefault(component);
    if (value === undefined) continue;
    if (isDropdown(component)) {
      if (!defaultIsSelectable(component, value)) continue;
    } else if (!isRequired(component) || !isCostNeutralDefault(value)) {
      continue;
    }
    if (component.displayIf) {
      // Only an explicitly open gate earns a write. `null` means the rule
      // referenced something we cannot resolve, and guessing there risks
      // adding cost the caller never asked for.
      if (evalDisplayIf(component.displayIf, cfg, getComponentDefault) !== true) continue;
    }
    fills[id] = value;
  }
  return fills;
}

/**
 * Non-destructively merge a template's missing defaults into a config.
 *
 * Returns a new object when anything was filled, or the input reference
 * when there was nothing to do (so callers relying on identity stay
 * correct). Never mutates the caller's config: the same object is held in
 * the estimate store and reused across saves.
 */
function applyTemplateDefaults(config, definition, estimateFor) {
  const fills = collectTemplateDefaults(definition, estimateFor, config);
  const ids = Object.keys(fills);
  if (ids.length === 0) return config;
  return { ...config, ...fills };
}

module.exports = { collectTemplateDefaults, applyTemplateDefaults };
