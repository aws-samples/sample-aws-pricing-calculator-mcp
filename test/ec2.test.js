const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { transformConfig } = require('../lib/aws/ec2');

describe('EC2 transformConfig', () => {
  it('produces required fields with minimal config', () => {
    const result = transformConfig({});
    assert.equal(result.tenancy.value, 'shared');
    assert.equal(result.selectedOS.value, 'linux');
    assert.equal(result.workloadSelection.value, 'consistent');
    assert.equal(result.instanceType.value, '');
    assert.deepEqual(result.workload.value, { workloadType: 'consistent', data: '1' });
    assert.equal(result.pricingStrategy.value.selectedOption, 'on-demand');
    assert.equal(result.ec2AdvancedPricingMetrics.value, 1);
    assert.equal(result.detailedMonitoringCheckbox.value, false);
    // dataTransferForEC2 is no longer injected by transformConfig — that
    // responsibility moved to lib/mcp/handler-helpers.js#applyDefaultFields
    // (sub-task A 2026-06-03), which reads the catalog's defaultFields
    // block. transformConfig now passes through whatever the merged
    // config supplied.
    assert.equal(result.dataTransferForEC2, undefined,
      'transformConfig must not auto-populate dataTransferForEC2 — that lives in catalog defaultFields now');
  });

  it('passes dataTransferForEC2 through when supplied (post-defaultFields-merge)', () => {
    const dt = { value: [{ entryType: 'INBOUND', value: '5', unit: 'gb_month' }] };
    const result = transformConfig({ dataTransferForEC2: dt });
    assert.deepEqual(result.dataTransferForEC2, dt);
  });

  it('maps quantity to workload data', () => {
    const result = transformConfig({ quantity: 4 });
    assert.equal(result.workload.value.data, '4');
  });

  it('passes through instanceType and OS', () => {
    const result = transformConfig({ instanceType: 'g6.12xlarge', selectedOS: 'windows' });
    assert.equal(result.instanceType.value, 'g6.12xlarge');
    assert.equal(result.selectedOS.value, 'windows');
  });

  it('includes storage when provided', () => {
    const result = transformConfig({ storageType: 'gp3', storageAmount: '100' });
    assert.equal(result.storageType.value, 'Storage General Purpose gp3 GB Mo');
    assert.deepEqual(result.storageAmount, { value: '100', unit: 'gb|NA' });
  });

  it('accepts storage as object', () => {
    const result = transformConfig({ storageAmount: { value: '50', unit: 'gb|NA' } });
    assert.deepEqual(result.storageAmount, { value: '50', unit: 'gb|NA' });
  });

  it('omits storage when not provided', () => {
    const result = transformConfig({});
    assert.equal(result.storageType, undefined);
    assert.equal(result.storageAmount, undefined);
  });

  // Production regression 2026-06-07: agents pass workload as an object
  // that does NOT match the canonical { value: { workloadType, data } }
  // envelope. Pre-fix: lib/aws/ec2.js fell through to `String(workloadInput)`
  // which produced "[object Object]" in the saved blob, rendering the
  // estimate read-only. Post-fix: malformed object input gets a
  // best-effort coercion (numeric-shaped value extracted if findable)
  // or falls back to the default of '1' rather than stringifying the
  // object. Either way "[object Object]" must never appear.
  it('does not stringify a malformed workload object to "[object Object]"', () => {
    const result = transformConfig({
      workload: { type: 'constant', values: { utilization: 80 } },
    });
    assert.notEqual(result.workload.value.data, '[object Object]',
      'malformed workload object must not produce literal "[object Object]" in the saved data');
  });

  it('falls back to default workload when input is malformed object', () => {
    const result = transformConfig({
      workload: { type: 'constant', values: { utilization: 80 } },
    });
    // Default is '1' (one instance). Better defaults than "[object Object]".
    assert.equal(result.workload.value.data, '1',
      'malformed object input should fall back to the default workload data');
  });

  it('accepts canonical envelope workload unchanged', () => {
    const wl = { value: { workloadType: 'consistent', data: '5' } };
    const result = transformConfig({ workload: wl });
    assert.deepEqual(result.workload, wl);
  });

  it('wraps scalar workload into the canonical envelope', () => {
    const result = transformConfig({ workload: 3 });
    assert.equal(result.workload.value.data, '3');
    assert.equal(result.workload.value.workloadType, 'consistent');
  });
});

describe('EC2 pricing strategy', () => {
  it('parses shorthand: computeSavings1yrNoUpfront', () => {
    const result = transformConfig({ pricingStrategy: 'computeSavings1yrNoUpfront' });
    const ps = result.pricingStrategy.value;
    assert.equal(ps.selectedOption, 'compute-savings');
    assert.equal(ps.term, '1 Year');
    assert.equal(ps.upfrontPayment, 'None');
  });

  it('parses shorthand: instanceSavings3yrAllUpfront', () => {
    const result = transformConfig({ pricingStrategy: 'instanceSavings3yrAllUpfront' });
    const ps = result.pricingStrategy.value;
    assert.equal(ps.selectedOption, 'instance-savings');
    assert.equal(ps.term, '3 Year');
    assert.equal(ps.upfrontPayment, 'All');
  });

  it('parses object format', () => {
    const result = transformConfig({
      pricingStrategy: { model: 'computeSavings', term: '1yr', upfrontPayment: 'None' },
    });
    const ps = result.pricingStrategy.value;
    assert.equal(ps.selectedOption, 'compute-savings');
    assert.equal(ps.term, '1 Year');
  });

  it('object format: documented "3 Year" yields 3-Year term (issue #33)', () => {
    // Regression: object-form term was forwarded verbatim and missed the
    // old `=== '3yr'` check, silently pricing as 1-Year.
    const result = transformConfig({
      pricingStrategy: { model: 'computeSavings', term: '3 Year', upfrontPayment: 'None' },
    });
    assert.equal(result.pricingStrategy.value.term, '3 Year');
  });

  it('object format: term is case-insensitive ("3 year" -> "3 Year")', () => {
    const result = transformConfig({
      pricingStrategy: { model: 'instanceSavings', term: '3 year', upfrontPayment: 'All' },
    });
    assert.equal(result.pricingStrategy.value.term, '3 Year');
  });

  it('object format: explicit "1 Year" is honored', () => {
    const result = transformConfig({
      pricingStrategy: { model: 'computeSavings', term: '1 Year', upfrontPayment: 'None' },
    });
    assert.equal(result.pricingStrategy.value.term, '1 Year');
  });

  it('object format: omitted term defaults to 3 Year (cheapest commitment)', () => {
    const result = transformConfig({
      pricingStrategy: { model: 'computeSavings', upfrontPayment: 'None' },
    });
    assert.equal(result.pricingStrategy.value.term, '3 Year');
  });

  it('remaps reserved to instanceSavings for shared tenancy', () => {
    const result = transformConfig({ pricingStrategy: 'reserved1yrNoUpfront', tenancy: 'shared' });
    assert.equal(result.pricingStrategy.value.selectedOption, 'instance-savings');
  });

  it('remaps convertible to computeSavings for shared tenancy', () => {
    const result = transformConfig({ pricingStrategy: 'convertible1yrNoUpfront', tenancy: 'shared' });
    assert.equal(result.pricingStrategy.value.selectedOption, 'compute-savings');
  });

  it('keeps reserved for dedicated tenancy', () => {
    const result = transformConfig({ pricingStrategy: 'reserved1yrNoUpfront', tenancy: 'dedicated' });
    assert.equal(result.pricingStrategy.value.selectedOption, 'standard');
  });

  it('handles on-demand with utilization', () => {
    const result = transformConfig({ pricingStrategy: 'ondemand', utilization: 75 });
    const ps = result.pricingStrategy.value;
    assert.equal(ps.selectedOption, 'on-demand');
    assert.equal(ps.utilizationValue, '75');
  });

  it('reads utilizationValue from a full pricingStrategy envelope (manifest shape)', () => {
    // Production case 2026-06-03 (estimate d12990538f21...): user asked
    // for 80% utilization, agent sent the manifest-canonical envelope
    // shape, transform silently coerced to 100%. The user pushed back
    // twice; agent gave up blaming the calculator UI. Lint can't catch
    // this — the saved blob is structurally valid.
    const result = transformConfig({
      pricingStrategy: {
        value: {
          selectedOption: 'on-demand',
          term: '1 Year',
          utilizationValue: '80',
          utilizationUnit: '%Utilized/Month',
        },
      },
    });
    assert.equal(result.pricingStrategy.value.utilizationValue, '80');
    assert.equal(result.pricingStrategy.value.selectedOption, 'on-demand');
  });

  it('reads utilizationValue from a half-envelope without .value layer', () => {
    // Some agents skip the .value wrapper; accept both shapes so we
    // don't silently default to 100% when the agent's intent is clear.
    const result = transformConfig({
      pricingStrategy: { utilizationValue: '50' },
    });
    assert.equal(result.pricingStrategy.value.utilizationValue, '50');
  });

  it('top-level utilization wins over envelope utilizationValue (explicit beats implicit)', () => {
    // If both are sent, top-level utilization is the explicit shorthand
    // and should take precedence — keeps existing behavior for callers
    // that mix the two shapes.
    const result = transformConfig({
      utilization: 60,
      pricingStrategy: { value: { utilizationValue: '99' } },
    });
    assert.equal(result.pricingStrategy.value.utilizationValue, '60');
  });

  it('defaults to on-demand when no pricingStrategy', () => {
    const result = transformConfig({});
    assert.equal(result.pricingStrategy.value.selectedOption, 'on-demand');
  });
});

// Agent report 2026-08-12: object-form pricingStrategy skipped all
// normalization — display-label models ("EC2 Instance Savings Plans"),
// catalog-documented model "standard", and full-word terms ("3 Year")
// silently priced as On-Demand / 1 Year. The contract now: both paths
// normalize through the same resolvers, and anything unresolvable
// throws instead of falling back.
describe('EC2 pricing normalization + fail-fast', () => {
  const { validatePricingStrategy } = require('../lib/aws/ec2');

  it('object form accepts display-label model (the agent-reported case)', () => {
    const result = transformConfig({
      tenancy: 'shared',
      pricingStrategy: { model: 'EC2 Instance Savings Plans', term: '3 Year' },
    });
    const ps = result.pricingStrategy.value;
    assert.equal(ps.selectedOption, 'instance-savings');
    assert.equal(ps.term, '3 Year');
  });

  it('object form accepts full-word term "3 Year" (catalog-documented format)', () => {
    const result = transformConfig({
      pricingStrategy: { model: 'instanceSavings', term: '3 Year', upfrontPayment: 'None' },
    });
    assert.equal(result.pricingStrategy.value.term, '3 Year');
    assert.equal(result.pricingStrategy.value.selectedOption, 'instance-savings');
  });

  it('object form accepts model "standard" as reserved (catalog-documented format)', () => {
    const result = transformConfig({
      tenancy: 'dedicated',
      pricingStrategy: { model: 'standard', term: '1 Year', upfrontPayment: 'None' },
    });
    assert.equal(result.pricingStrategy.value.selectedOption, 'standard');
  });

  it('model "standard" under shared tenancy remaps like reserved', () => {
    const result = transformConfig({
      tenancy: 'shared',
      pricingStrategy: { model: 'standard', term: '1 Year' },
    });
    assert.equal(result.pricingStrategy.value.selectedOption, 'instance-savings');
  });

  it('accepts saved-blob style selectedOption values (import re-transform)', () => {
    const result = transformConfig({
      pricingStrategy: { model: 'compute-savings', term: '3yr' },
    });
    assert.equal(result.pricingStrategy.value.selectedOption, 'compute-savings');
    assert.equal(result.pricingStrategy.value.term, '3 Year');
  });

  it('normalizes upfrontPayment variants ("No Upfront", "all")', () => {
    const a = transformConfig({ pricingStrategy: { model: 'computeSavings', upfrontPayment: 'No Upfront' } });
    assert.equal(a.pricingStrategy.value.upfrontPayment, 'None');
    const b = transformConfig({ pricingStrategy: { model: 'computeSavings', upfrontPayment: 'all' } });
    assert.equal(b.pricingStrategy.value.upfrontPayment, 'All');
  });

  it('throws on unresolvable object model instead of falling back to on-demand', () => {
    assert.throws(
      () => transformConfig({ pricingStrategy: { model: 'banana', term: '1 Year' } }),
      /Invalid pricingStrategy model.*banana.*Valid model values/s);
  });

  it('throws on unresolvable term instead of degrading to 1 Year', () => {
    assert.throws(
      () => transformConfig({ pricingStrategy: { model: 'instanceSavings', term: '5 Year' } }),
      /Invalid pricingStrategy term/);
  });

  it('throws on unresolvable upfrontPayment', () => {
    assert.throws(
      () => transformConfig({ pricingStrategy: { model: 'instanceSavings', upfrontPayment: 'half' } }),
      /Invalid pricingStrategy upfrontPayment/);
  });

  // Issue #36: object-form "50% upfront" exercises the suffix-strip-to-empty
  // edge in resolveUpfront ("upfront" -> ""), the exact string that in 1.2.9
  // slipped past normalization and saved a read-only $0 line item.
  it('rejects percentage-with-suffix upfront ("50% upfront") — issue #36', () => {
    const cfg = { model: 'computeSavings', term: '3yr', upfrontPayment: '50% upfront' };
    assert.equal(validatePricingStrategy(cfg).ok, false);
    assert.throws(
      () => transformConfig({ pricingStrategy: cfg }),
      /Invalid pricingStrategy upfrontPayment/);
  });

  it('throws on unresolvable string instead of falling back to on-demand', () => {
    assert.throws(
      () => transformConfig({ pricingStrategy: 'best effort pricing please' }),
      /Invalid pricingStrategy model/);
  });

  it('string display label still fuzzy-matches (control for the fix)', () => {
    const result = transformConfig({ pricingStrategy: 'EC2 Instance Savings Plans' });
    assert.equal(result.pricingStrategy.value.selectedOption, 'instance-savings');
  });

  it('builds the calculator UI Spot payload with the assumed discount', () => {
    const fromString = transformConfig({ pricingStrategy: 'spot' }).pricingStrategy.value;
    assert.deepEqual(fromString, {
      selectedOption: 'spot', spotDiscountPercentage: '54',
    });
    assert.equal(fromString.term, undefined, 'Spot has no RI/SP term');
    assert.equal(fromString.upfrontPayment, undefined, 'Spot has no upfront payment');
    assert.equal(fromString.model, undefined, 'model is agent-facing, not a saved-blob field');
    assert.equal(fromString.utilizationValue, undefined,
      'Spot is priced for the full month; utilizationValue is not a Spot field');

    const fromObject = transformConfig({ pricingStrategy: { model: 'spot' } }).pricingStrategy.value;
    assert.deepEqual(fromObject, {
      selectedOption: 'spot', spotDiscountPercentage: '54',
    });
  });

  it('rejects partial utilization for Spot instead of silently ignoring it', () => {
    assert.throws(
      () => transformConfig({ pricingStrategy: 'spot', utilization: 50 }),
      /full month/i);
  });

  it('allows full-month utilization for Spot', () => {
    const result = transformConfig({ pricingStrategy: 'spot', utilization: 100 });
    assert.deepEqual(result.pricingStrategy.value, {
      selectedOption: 'spot', spotDiscountPercentage: '54',
    });
  });

  it('utilization envelope without model still defaults to on-demand (no false rejection)', () => {
    const result = transformConfig({ pricingStrategy: { value: { utilizationValue: '80' } } });
    assert.equal(result.pricingStrategy.value.selectedOption, 'on-demand');
    assert.equal(result.pricingStrategy.value.utilizationValue, '80');
  });

  it('validatePricingStrategy mirrors the transform contract', () => {
    assert.equal(validatePricingStrategy({ model: 'EC2 Instance Savings Plans', term: '3 Year' }).ok, true);
    assert.equal(validatePricingStrategy('ondemand').ok, true);
    assert.equal(validatePricingStrategy(undefined).ok, true);
    const bad = validatePricingStrategy({ model: 'banana' });
    assert.equal(bad.ok, false);
    assert.match(bad.error, /Valid model values/);
    const badTerm = validatePricingStrategy({ model: 'instanceSavings', term: 'forever' });
    assert.equal(badTerm.ok, false);
    assert.match(badTerm.error, /Valid term values/);
  });
});

describe('EC2 Spot utilization validation', () => {
  const { validateSpotUtilization } = require('../lib/aws/ec2');

  it('rejects a partial-utilization Spot config', () => {
    const r = validateSpotUtilization({ pricingStrategy: 'spot', utilization: 50 });
    assert.equal(r.ok, false);
    assert.match(r.error, /full month/i);
  });

  it('rejects utilizationValue inside a Spot pricing envelope', () => {
    const r = validateSpotUtilization({
      pricingStrategy: { value: { selectedOption: 'spot', utilizationValue: '50' } },
    });
    assert.equal(r.ok, false);
    assert.match(r.error, /full month/i);
  });

  it('allows Spot at full-month utilization', () => {
    assert.deepEqual(validateSpotUtilization({ pricingStrategy: 'spot', utilization: 100 }), { ok: true });
    assert.deepEqual(validateSpotUtilization({ pricingStrategy: 'spot' }), { ok: true });
  });

  it('does not apply the Spot restriction to On-Demand', () => {
    assert.deepEqual(validateSpotUtilization({ pricingStrategy: 'ondemand', utilization: 50 }), { ok: true });
  });
});

describe('EC2 tenancy-remap trace event', () => {
  // The remap inside buildPricingStrategy stays (otherwise existing
  // shared+reserved saves would break). Sub-task C 2026-06-04 added
  // a trace event so observability can detect the asked-X-got-Y
  // divergence, since the saved blob alone shows only the post-remap
  // state. Capture the trace stream by stubbing trace-logger.
  const TRACE_LOGGER_PATH = require.resolve('../lib/trace/trace-logger');
  const TRACE_EVENTS_PATH = require.resolve('../lib/trace/trace-events');
  const EC2_PATH = require.resolve('../lib/aws/ec2');

  function withCapturedEmits(fn) {
    delete require.cache[TRACE_LOGGER_PATH];
    delete require.cache[TRACE_EVENTS_PATH];
    delete require.cache[EC2_PATH];
    const captured = [];
    require.cache[TRACE_LOGGER_PATH] = {
      exports: {
        emit: (event, payload) => { captured.push({ event, payload }); },
      },
    };
    const { transformConfig: tc } = require('../lib/aws/ec2');
    fn(tc);
    delete require.cache[TRACE_LOGGER_PATH];
    delete require.cache[TRACE_EVENTS_PATH];
    delete require.cache[EC2_PATH];
    return captured;
  }

  it('emits ec2.tenancy_remap when shared tenancy remaps reserved → instance-savings', () => {
    const captured = withCapturedEmits((tc) => {
      tc({ pricingStrategy: 'reserved1yrNoUpfront', tenancy: 'shared' });
    });
    const remaps = captured.filter(c => c.event === 'ec2.tenancy_remap');
    assert.equal(remaps.length, 1, 'expected one remap event');
    assert.equal(remaps[0].payload.asked, 'reserved');
    assert.equal(remaps[0].payload.got, 'instanceSavings');
    assert.equal(remaps[0].payload.tenancy, 'shared');
  });

  it('emits ec2.tenancy_remap when shared tenancy remaps convertible → compute-savings', () => {
    const captured = withCapturedEmits((tc) => {
      tc({ pricingStrategy: 'convertible1yrAllUpfront', tenancy: 'shared' });
    });
    const remaps = captured.filter(c => c.event === 'ec2.tenancy_remap');
    assert.equal(remaps.length, 1);
    assert.equal(remaps[0].payload.asked, 'convertible');
    assert.equal(remaps[0].payload.got, 'computeSavings');
  });

  it('does NOT emit ec2.tenancy_remap when no remap happens (dedicated tenancy)', () => {
    const captured = withCapturedEmits((tc) => {
      tc({ pricingStrategy: 'reserved1yrNoUpfront', tenancy: 'dedicated' });
    });
    const remaps = captured.filter(c => c.event === 'ec2.tenancy_remap');
    assert.equal(remaps.length, 0,
      'dedicated tenancy preserves reserved — no remap, no event');
  });

  it('does NOT emit ec2.tenancy_remap for on-demand or savings-plan inputs', () => {
    const captured = withCapturedEmits((tc) => {
      tc({ pricingStrategy: 'ondemand', tenancy: 'shared' });
      tc({ pricingStrategy: 'instanceSavings1yrNoUpfront', tenancy: 'shared' });
    });
    const remaps = captured.filter(c => c.event === 'ec2.tenancy_remap');
    assert.equal(remaps.length, 0);
  });
});

describe('EC2 On-Demand utilizationUnit', () => {
  const { validateUtilizationUnit } = require('../lib/aws/ec2');
  const ps = (config) => transformConfig({ pricingStrategy: 'ondemand', ...config }).pricingStrategy.value;

  it('keeps %Utilized/Month when no unit is given', () => {
    assert.equal(ps({ utilization: '80' }).utilizationUnit, '%Utilized/Month');
  });

  it('saves Hours/Month with the hour count', () => {
    const v = ps({ utilization: '145', utilizationUnit: 'Hours/Month' });
    assert.equal(v.utilizationValue, '145');
    assert.equal(v.utilizationUnit, 'Hours/Month');
  });

  it('accepts Hours/Day and Hours/Week', () => {
    assert.equal(ps({ utilization: '8', utilizationUnit: 'Hours/Day' }).utilizationUnit, 'Hours/Day');
    assert.equal(ps({ utilization: '40', utilizationUnit: 'Hours/Week' }).utilizationUnit, 'Hours/Week');
  });

  it('accepts only the calculator unit ids (no aliases)', () => {
    assert.throws(() => ps({ utilization: '200', utilizationUnit: 'hoursPerMonth' }), /utilizationUnit/);
  });

  it('keeps the unit from a re-imported saved envelope, including the UI { value, label } shape', () => {
    const saved = { value: { selectedOption: 'on-demand', utilizationValue: '730', utilizationUnit: 'Hours/Month' } };
    assert.equal(ps({ pricingStrategy: saved }).utilizationUnit, 'Hours/Month');
    const ui = { value: { selectedOption: 'on-demand', utilizationValue: '8', utilizationUnit: { value: 'Hours/Day', label: 'Hours / Day' } } };
    assert.equal(ps({ pricingStrategy: ui }).utilizationUnit, 'Hours/Day');
  });

  it('rejects an unknown unit', () => {
    assert.throws(() => ps({ utilization: '5', utilizationUnit: 'Minutes/Day' }), /utilizationUnit/);
    assert.equal(validateUtilizationUnit({ utilization: '5', utilizationUnit: 'Minutes/Day' }).ok, false);
  });

  it('rejects utilization above the unit maximum', () => {
    assert.equal(validateUtilizationUnit({ utilization: '875', utilizationUnit: 'Hours/Month' }).ok, false);
    assert.equal(validateUtilizationUnit({ utilization: '25', utilizationUnit: 'Hours/Day' }).ok, false);
    assert.equal(validateUtilizationUnit({ utilization: '730', utilizationUnit: 'Hours/Month' }).ok, true);
  });

  it('does not add a range check to percent-only configs', () => {
    assert.equal(validateUtilizationUnit({ utilization: '80' }).ok, true);
  });
});
