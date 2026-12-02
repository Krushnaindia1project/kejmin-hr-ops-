import React from 'react';
import { getInAppPreviewKind } from '../services/firebaseStorageService';

export const DriveSvg: React.FC<{
  badge?: 'windows' | 'shortcut' | 'none';
  width?: number;
  height?: number;
}> = ({ badge = 'none', width = 46, height = 42 }) => (
  <svg width={width} height={height} viewBox="0 0 46 42" fill="none" aria-hidden="true">
    <path d="M9 14L14 10H38L43 14V24H9V14Z" fill="#E3E6E8" />
    <path d="M14 10H38L43 14H9L14 10Z" fill="#F2F4F5" />
    <rect x="9" y="21" width="34" height="9" rx="1.2" fill="#3B3F42" />
    <rect x="10" y="22" width="32" height="1.2" fill="#5A5F63" />
    <circle cx="14.5" cy="25.5" r="1.6" fill="#4CD964" />
    <rect x="27" y="24.5" width="11" height="2" rx="0.8" fill="#1F2224" />
    {badge === 'windows' && (
      <g transform="translate(2, 3)">
        <rect x="0" y="0" width="6.5" height="6.5" fill="#0078D4" />
        <rect x="7.5" y="0" width="6.5" height="6.5" fill="#0078D4" />
        <rect x="0" y="7.5" width="6.5" height="6.5" fill="#0078D4" />
        <rect x="7.5" y="7.5" width="6.5" height="6.5" fill="#0078D4" />
      </g>
    )}
    {badge === 'shortcut' && (
      <g transform="translate(1, 27)">
        <rect
          x="0"
          y="0"
          width="13"
          height="13"
          rx="1.5"
          fill="#ffffff"
          stroke="#2e8b57"
          strokeWidth="1.2"
        />
        <path
          d="M3.5 9.5C4 6.5 6 5.5 9 5.5V3.5L12 6.5L9 9.5V7.5C7 7.5 5.5 8 4.5 9.5H3.5Z"
          fill="#2e8b57"
        />
      </g>
    )}
  </svg>
);

export const FolderSvg: React.FC<{ size?: number }> = ({ size = 20 }) => (
  <svg width={size} height={size} viewBox="0 0 20 20" fill="none" aria-hidden="true">
    <path
      d="M2 5.2C2 4.32 2.72 3.6 3.6 3.6H7.6L9.3 5.3H16.4C17.28 5.3 18 6.02 18 6.9V15.2C18 16.08 17.28 16.8 16.4 16.8H3.6C2.72 16.8 2 16.08 2 15.2V5.2Z"
      fill="#F2C84B"
    />
    <path
      d="M2 7.2H18V15.2C18 16.08 17.28 16.8 16.4 16.8H3.6C2.72 16.8 2 16.08 2 15.2V7.2Z"
      fill="#F8D775"
    />
    <path d="M2 7.2H18" stroke="#E0B435" strokeWidth="0.7" />
  </svg>
);

export const FileTypeSvg: React.FC<{
  mimeType?: string;
  fileName: string;
  size?: number;
}> = ({ mimeType, fileName, size = 20 }) => {
  const ext = fileName.includes('.') ? fileName.split('.').pop()?.toLowerCase() || '' : '';
  const previewKind = getInAppPreviewKind(mimeType || '', fileName);

  if (ext === 'xlsx' || ext === 'xls' || ext === 'xlsm' || ext === 'xlsb' || ext === 'csv' || previewKind === 'spreadsheet') {
    return (
      <svg width={size} height={size} viewBox="0 0 20 20" fill="none" aria-hidden="true">
        <path d="M4 2.5H12.5L16 6V17.5H4V2.5Z" fill="#ffffff" stroke="#8C959F" strokeWidth="1.1" />
        <rect x="2.5" y="7" width="8.5" height="7.5" rx="1.2" fill="#107C41" />
        <path d="M5 9L8.5 12.5M8.5 9L5 12.5" stroke="#ffffff" strokeWidth="1.3" strokeLinecap="round" />
      </svg>
    );
  }

  if (ext === 'pdf' || previewKind === 'pdf') {
    return (
      <svg width={size} height={size} viewBox="0 0 20 20" fill="none" aria-hidden="true">
        <path d="M4 2.5H12.5L16 6V17.5H4V2.5Z" fill="#ffffff" stroke="#8C959F" strokeWidth="1.1" />
        <rect x="2.5" y="7.5" width="11" height="6.5" rx="1.2" fill="#D13438" />
        <text
          x="3.7"
          y="12.3"
          fill="#ffffff"
          fontSize="4.6"
          fontWeight="700"
          fontFamily="Segoe UI, sans-serif"
        >
          PDF
        </text>
      </svg>
    );
  }

  if (ext === 'doc' || ext === 'docx') {
    return (
      <svg width={size} height={size} viewBox="0 0 20 20" fill="none" aria-hidden="true">
        <path d="M4 2.5H12.5L16 6V17.5H4V2.5Z" fill="#ffffff" stroke="#8C959F" strokeWidth="1.1" />
        <rect x="2.5" y="7" width="8.5" height="7.5" rx="1.2" fill="#185ABD" />
        <path
          d="M4.5 9.2L5.5 12.5L6.7 10L7.9 12.5L8.9 9.2"
          stroke="#ffffff"
          strokeWidth="1.1"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      </svg>
    );
  }

  if (previewKind === 'image') {
    return (
      <svg width={size} height={size} viewBox="0 0 20 20" fill="none" aria-hidden="true">
        <rect x="2.5" y="3.5" width="15" height="13" rx="1.8" fill="#EFF6FF" stroke="#3B82F6" strokeWidth="1.1" />
        <circle cx="7" cy="7.5" r="1.4" fill="#F59E0B" />
        <path d="M3.5 14.5L7.5 10.5L10.5 13L13 10.8L16.5 14.5H3.5Z" fill="#2563EB" />
      </svg>
    );
  }

  if (previewKind === 'video') {
    return (
      <svg width={size} height={size} viewBox="0 0 20 20" fill="none" aria-hidden="true">
        <rect x="2.5" y="4" width="15" height="12" rx="1.8" fill="#F5F3FF" stroke="#7C3AED" strokeWidth="1.1" />
        <path d="M8 7.2L13.5 10L8 12.8V7.2Z" fill="#7C3AED" />
      </svg>
    );
  }

  if (previewKind === 'audio') {
    return (
      <svg width={size} height={size} viewBox="0 0 20 20" fill="none" aria-hidden="true">
        <path d="M4.5 2.5H12L15.5 6V17.5H4.5V2.5Z" fill="#ffffff" stroke="#0D9488" strokeWidth="1.1" />
        <path d="M9 13.5V7.5L13 6.5V12" stroke="#0D9488" strokeWidth="1.2" strokeLinecap="round" />
        <circle cx="7.8" cy="13.5" r="1.4" fill="#0D9488" />
        <circle cx="11.8" cy="12" r="1.4" fill="#0D9488" />
      </svg>
    );
  }

  if (previewKind === 'text' || ext === 'json' || ext === 'xml' || ext === 'txt' || ext === 'log') {
    return (
      <svg width={size} height={size} viewBox="0 0 20 20" fill="none" aria-hidden="true">
        <path d="M4.5 2.5H12L15.5 6V17.5H4.5V2.5Z" fill="#ffffff" stroke="#64748B" strokeWidth="1.1" />
        <path d="M12 2.5V6H15.5" stroke="#64748B" strokeWidth="1.1" />
        <path d="M6.8 9.2H13.2M6.8 11.7H13.2M6.8 14.2H10.8" stroke="#64748B" strokeWidth="1.1" strokeLinecap="round" />
      </svg>
    );
  }

  return (
    <svg width={size} height={size} viewBox="0 0 20 20" fill="none" aria-hidden="true">
      <path d="M4.5 2.5H12L15.5 6V17.5H4.5V2.5Z" fill="#ffffff" stroke="#7A7A7A" strokeWidth="1.1" />
      <path d="M12 2.5V6H15.5" stroke="#7A7A7A" strokeWidth="1.1" />
    </svg>
  );
};

export function describeFileType(mimeType?: string, fileName?: string): string {
  const name = (fileName || '').toLowerCase();
  const ext = name.includes('.') ? name.split('.').pop() || '' : '';
  switch (ext) {
    case 'xlsx':
    case 'xlsm':
    case 'xlsb':
    case 'xls':
      return 'Microsoft Excel Worksheet';
    case 'csv':
      return 'Comma Separated Values';
    case 'pdf':
      return 'PDF Document';
    case 'docx':
    case 'doc':
      return 'Microsoft Word Document';
    case 'pptx':
    case 'ppt':
      return 'PowerPoint Presentation';
    case 'png':
      return 'PNG Image';
    case 'jpg':
    case 'jpeg':
    case 'jfif':
      return 'JPEG Image';
    case 'webp':
      return 'WebP Image';
    case 'svg':
      return 'SVG Vector Image';
    case 'mp4':
    case 'mov':
    case 'webm':
      return `${ext.toUpperCase()} Video`;
    case 'mp3':
    case 'wav':
    case 'm4a':
    case 'ogg':
      return `${ext.toUpperCase()} Audio`;
    case 'json':
      return 'JSON Source File';
    case 'txt':
    case 'log':
    case 'md':
      return 'Text Document';
    case 'zip':
    case 'rar':
    case '7z':
      return 'Compressed Archive';
    default:
      if (mimeType && mimeType !== 'application/octet-stream') {
        return mimeType;
      }
      return ext ? `${ext.toUpperCase()} File` : 'Shared File';
  }
}
