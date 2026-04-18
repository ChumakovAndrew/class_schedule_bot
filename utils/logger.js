let requestCount = 0;

export function logRequest(url) {
  requestCount++;
  console.log(`Request ${requestCount}: ${url}`);
}

export function getRequestCount() {
  return requestCount;
}

export function resetRequestCount() {
  requestCount = 0;
}

export function logParsingStart() {
  console.log('Starting parsing...');
  resetRequestCount();
}

export function logParsingEnd() {
  console.log(`Parsing finished. Total requests: ${getRequestCount()}`);
}