export function BrandLogo() {
  return (
    <svg className="brandLogo" viewBox="17 14 92 92" width={24} height={24} aria-hidden="true" focusable="false">
      <g fill="currentColor" fillRule="evenodd">
        <path d="M58.6 19.2a3 3 0 0 1 2.8 0l29.4 14.3a1.4 1.4 0 0 1 0 2.5L60 52.5 28.8 36a1.4 1.4 0 0 1 0-2.5Z" />
        <path d="M28 39.5 56.2 54a3 3 0 0 1 1.8 2.7v11.6L28 53Zm2.6 9.8a2.2 2.2 0 1 0 4.4 0 2.2 2.2 0 1 0-4.4 0Z" />
        <path d="M28 56.2 58 71.5V74c.3 8.6 5.4 16.3 14 20.3l-10.6 6.2a3 3 0 0 1-2.9.1L29.7 86A3 3 0 0 1 28 83.3V72.7l28.3 14.6a1.2 1.2 0 0 0 1.7-1.1v-1.5L28 69.2Zm2.6 9.4a2.2 2.2 0 1 0 4.4 0 2.2 2.2 0 1 0-4.4 0Zm0 16a2.2 2.2 0 1 0 4.4 0 2.2 2.2 0 1 0-4.4 0Z" />
      </g>
      <path className="brandLogoShield" d="M61.3 54.7 92.3 39.5v14l6 2.4V69c0 11.5-7.5 20.3-18.5 24.7C69 89 61.3 80 61.3 69Z" />
      <path className="brandLogoCheck" d="m70.5 69.8 6.3 6.5 13.7-15" />
    </svg>
  );
}

export function BrandWordmark() {
  return (
    <h1 className="brandWordmark" aria-label="serverSENTINEL">
      <span aria-hidden="true">server</span><span aria-hidden="true">SENTINEL</span>
    </h1>
  );
}
