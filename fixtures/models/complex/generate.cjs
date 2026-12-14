'use strict';

const { main } = require('../generate.cjs');
const { mixCases } = require('./cases.cjs');
const { telemetryCases } = require('./telemetry.cjs');

main([...mixCases, ...telemetryCases]);
