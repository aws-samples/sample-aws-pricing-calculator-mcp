// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

/**
 * Issue #62: a saved service prices at $0 when a dropdown carrying a
 * manifest default is omitted from the config.
 *
 * The calculator PAGE pre-fills those dropdowns before it prices anything,
 * so the page and the saved-blob path start from different inputs. Omitting
 * dynamoDbOnDemand's `selectTableClass` leaves the pricing engine with no
 * table class to resolve a rate card against and the whole line renders
 * $0.00 — read and write rates drop out of the rendered config entirely.
 *
 * These tests cover the pure default-collection rules. The builder wiring
 * (fill AFTER template inference) is covered in test/estimate-builder.test.js.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { collectTemplateDefaults, applyTemplateDefaults } = require('../lib/aws/template-defaults');

// dynamoDbOnDemand-shaped: one dropdown carrying defaultDropDownItem.
const ddbDef = {
  serviceCode: 'dynamoDbOnDemand',
  templates: [{
    id: 'dynamoDBOnDemand',
    cards: [{
      inputSection: {
        components: [
          { id: 'dataStorageSize', type: 'input', subType: 'fileSize' },
          { id: 'selectTableClass', type: 'input', subType: 'dropdown', defaultDropDownItem: 'standard' },
        ],
      },
    }],
  }],
};

describe('collectTemplateDefaults — omitted dropdowns (issue #62)', () => {
  it('fills a dropdown the config omits, using defaultDropDownItem', () => {
    const fills = collectTemplateDefaults(ddbDef, 'dynamoDBOnDemand', {
      dataStorageSize: { value: '20', unit: 'gb|NA' },
    });
    assert.deepEqual(fills, { selectTableClass: 'standard' });
  });

  it('leaves a dropdown the config already sets alone', () => {
    const fills = collectTemplateDefaults(ddbDef, 'dynamoDBOnDemand', {
      selectTableClass: 'standardInfrequentAccess',
    });
    assert.deepEqual(fills, {},
      'an explicit choice must never be overwritten by the manifest default');
  });

  it('returns nothing when the template id does not resolve', () => {
    assert.deepEqual(collectTemplateDefaults(ddbDef, 'noSuchTemplate', {}), {});
  });

  it('reads defaults from the RESOLVED template only', () => {
    // extractInputFields() dedups by id:type and keeps only the FIRST
    // template a field appeared in, so its templateId cannot be trusted
    // for multi-template services. Walking the resolved template is the
    // only correct scoping: a field that exists solely on the OTHER
    // template must not be filled.
    const twoTemplateDef = {
      serviceCode: 'svc',
      templates: [
        {
          id: 'templateA',
          cards: [{ inputSection: { components: [
            { id: 'onlyOnA', type: 'input', subType: 'dropdown', defaultDropDownItem: 'a-default' },
          ] } }],
        },
        {
          id: 'templateB',
          cards: [{ inputSection: { components: [
            { id: 'onlyOnB', type: 'input', subType: 'dropdown', defaultDropDownItem: 'b-default' },
          ] } }],
        },
      ],
    };
    assert.deepEqual(collectTemplateDefaults(twoTemplateDef, 'templateB', {}),
      { onlyOnB: 'b-default' });
  });

  it('skips a dropdown with no declared default', () => {
    const def = {
      templates: [{ id: 'tpl', cards: [{ inputSection: { components: [
        { id: 'noDefault', type: 'input', subType: 'dropdown' },
      ] } }] }],
    };
    assert.deepEqual(collectTemplateDefaults(def, 'tpl', {}), {});
  });

  it('skips a disabled field', () => {
    const def = {
      templates: [{ id: 'tpl', cards: [{ inputSection: { components: [
        { id: 'readOnly', type: 'input', subType: 'dropdown', defaultDropDownItem: 'x', isDisabled: 'true' },
      ] } }] }],
    };
    assert.deepEqual(collectTemplateDefaults(def, 'tpl', {}), {});
  });

  it('skips columnFormIPM composites', () => {
    // Auto-filling a whole instance table is the very thing the
    // column-form-default-trap lint predicate exists to refuse (it adds
    // node counts the caller never authorized). Leave those to the lint.
    const def = {
      templates: [{ id: 'tpl', cards: [{ inputSection: { components: [
        { id: 'columnFormIPM_1', type: 'input', subType: 'columnFormIPM', defaultValue: 3 },
      ] } }] }],
    };
    assert.deepEqual(collectTemplateDefaults(def, 'tpl', {}), {});
  });
});

describe('collectTemplateDefaults — required non-dropdown fields', () => {
  // amazonCognito's CognitoEssentials template genuinely carries
  // optimizationRateTokenRequests / optimizationRateAppClients as
  // percentInput, validations.required: true, defaultValue 0. The catalog
  // trap says do not put them in the config (they skew template
  // inference toward Lite, which prices 10K MAU at $0); the save-time
  // lint says they are required and missing. Filling them from the
  // template default after inference satisfies both.
  const cognitoDef = {
    serviceCode: 'amazonCognito',
    templates: [{
      id: 'CognitoEssentials',
      cards: [{ inputSection: { components: [
        { id: 'cognito_NumberOfMAUs_Essential', type: 'input', subType: 'numericInput' },
        { id: 'optimizationRateTokenRequests', type: 'input', subType: 'percentInput',
          defaultValue: 0, validations: { required: true } },
        { id: 'optimizationRateAppClients', type: 'input', subType: 'percentInput',
          defaultValue: 0, validations: { required: true } },
      ] } }],
    }],
  };

  it('fills required fields that declare a default', () => {
    const fills = collectTemplateDefaults(cognitoDef, 'CognitoEssentials', {
      cognito_NumberOfMAUs_Essential: '100000',
    });
    assert.deepEqual(fills, {
      optimizationRateTokenRequests: 0,
      optimizationRateAppClients: 0,
    });
  });

  it('does NOT fill an optional non-dropdown field that declares a default', () => {
    // Optional numeric defaults are the calculator's own business. Filling
    // them would change cost for workloads the caller never opted into.
    const def = {
      templates: [{ id: 'tpl', cards: [{ inputSection: { components: [
        { id: 'optionalHours', type: 'input', subType: 'numericInput', defaultValue: 730 },
      ] } }] }],
    };
    assert.deepEqual(collectTemplateDefaults(def, 'tpl', {}), {});
  });

  it('does NOT fill a required field whose default is non-zero', () => {
    // amazonRDSForSQLServer's volumeStorageAmount is required with default
    // 100, and amazonElasticBlockStore's utilizationPercent with 50.
    // Writing those buys 100 GB of storage, or halves a utilization, that
    // the caller never asked for. Only a zero default is provably
    // cost-neutral, which is the same line the column-form-default-trap
    // predicate already draws for composite tables.
    const def = {
      templates: [{ id: 'tpl', cards: [{ inputSection: { components: [
        { id: 'volumeStorageAmount', type: 'input', subType: 'numericInput',
          defaultValue: 100, validations: { required: true } },
        { id: 'utilizationPercent', type: 'input', subType: 'percentInput',
          defaultValue: 50, validations: { required: true } },
      ] } }] }],
    };
    assert.deepEqual(collectTemplateDefaults(def, 'tpl', {}), {});
  });

  it('fills a required field whose zero default is written as a string', () => {
    const def = {
      templates: [{ id: 'tpl', cards: [{ inputSection: { components: [
        { id: 'zeroish', type: 'input', subType: 'numericInput',
          defaultValue: '0', validations: { required: true } },
      ] } }] }],
    };
    assert.deepEqual(collectTemplateDefaults(def, 'tpl', {}), { zeroish: '0' });
  });
});

describe('collectTemplateDefaults — dropdown defaults must be real option ids', () => {
  // defaultDropDownItem frequently holds a LABEL rather than an option id.
  // amazonRDSPostgreSQLDB's createRDSProxy, DatabaseInsightsSelected and
  // addRDSExtendedSupport all declare options [{id:"1",label:"Yes"},
  // {id:"0",label:"No"}] with defaultDropDownItem "Yes" — and
  // retentionPeriod's "Yes" is not even one of its labels. Writing those
  // strings would put an invalid option id in the saved blob and switch on
  // cost-bearing features nobody chose.
  it('skips a dropdown whose default is not one of its option ids', () => {
    const def = {
      templates: [{ id: 'tpl', cards: [{ inputSection: { components: [
        { id: 'createRDSProxy', type: 'input', subType: 'dropdown',
          defaultDropDownItem: 'Yes',
          options: [{ id: '1', label: 'Yes' }, { id: '0', label: 'No' }] },
      ] } }] }],
    };
    assert.deepEqual(collectTemplateDefaults(def, 'tpl', {}), {});
  });

  it('fills a dropdown whose default IS one of its option ids', () => {
    const def = {
      templates: [{ id: 'tpl', cards: [{ inputSection: { components: [
        { id: 'selectTableClass', type: 'input', subType: 'dropdown',
          defaultDropDownItem: 'standard',
          options: [{ id: 'standard' }, { id: 'IA' }] },
      ] } }] }],
    };
    assert.deepEqual(collectTemplateDefaults(def, 'tpl', {}), { selectTableClass: 'standard' });
  });

  it('fills a dropdown that declares no options (nothing to validate against)', () => {
    const def = {
      templates: [{ id: 'tpl', cards: [{ inputSection: { components: [
        { id: 'freeform', type: 'input', subType: 'dropdown', defaultDropDownItem: 'whatever' },
      ] } }] }],
    };
    assert.deepEqual(collectTemplateDefaults(def, 'tpl', {}), { freeform: 'whatever' });
  });
});

describe('collectTemplateDefaults — displayIf gating', () => {
  // awsEtlJobsAndDevelopmentEndpoints/template_0 shape. The worker
  // architecture dropdowns are gated on a specific glue-version option id
  // that is NOT the glue version's own default, so under the filled
  // defaults they are hidden and must not be written.
  const glueDef = {
    serviceCode: 'awsEtlJobsAndDevelopmentEndpoints',
    templates: [{
      id: 'template_0',
      cards: [{ inputSection: { components: [
        { id: 'glueVersionSparkJobs', type: 'input', subType: 'dropdown',
          defaultDropDownItem: 'ETL Job run' },
        { id: 'workerArchitectureSparkJobs', type: 'input', subType: 'dropdown',
          defaultDropDownItem: 'x86',
          displayIf: { '==': [{ type: 'component', id: 'glueVersionSparkJobs' }, 'some-other-option-id'] } },
      ] } }],
    }],
  };

  it('skips a gated dropdown whose gate is false under the filled defaults', () => {
    const fills = collectTemplateDefaults(glueDef, 'template_0', {
      numberOfDPUsForApacheSpark: 2,
    });
    assert.deepEqual(fills, { glueVersionSparkJobs: 'ETL Job run' },
      'the hidden worker-architecture dropdown must not be written');
  });

  it('fills a gated dropdown whose gate is satisfied by the config', () => {
    const fills = collectTemplateDefaults(glueDef, 'template_0', {
      glueVersionSparkJobs: 'some-other-option-id',
    });
    assert.deepEqual(fills, { workerArchitectureSparkJobs: 'x86' },
      'the gate is open, so its dependent dropdown is visible and must be filled');
  });
});

describe('applyTemplateDefaults', () => {
  it('returns a new config carrying the fills, without mutating the input', () => {
    const config = { dataStorageSize: { value: '20', unit: 'gb|NA' } };
    const out = applyTemplateDefaults(config, ddbDef, 'dynamoDBOnDemand');
    assert.equal(out.selectTableClass, 'standard');
    assert.equal(config.selectTableClass, undefined,
      'the caller-owned config object must not be mutated');
  });

  it('returns the same reference when there is nothing to fill', () => {
    const config = { selectTableClass: 'standard' };
    assert.equal(applyTemplateDefaults(config, ddbDef, 'dynamoDBOnDemand'), config);
  });

  it('is a no-op when the definition is missing', () => {
    const config = { a: 1 };
    assert.equal(applyTemplateDefaults(config, null, 'tpl'), config);
  });
});
