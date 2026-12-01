'use strict';

const params = new URLSearchParams(location.search);
document.getElementById('n').textContent = params.get('n') || '';
document.getElementById('label').textContent = params.get('label') || `Screen ${params.get('n') || ''}`;
