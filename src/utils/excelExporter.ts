import ExcelJS from 'exceljs';

interface SheetConfig {
  name: string;
  title: string;
  subtitle: string;
  filters: string;
  headers: string[];
  rows: (string | number)[][];
  hasTotalRow?: boolean;
}

export async function exportStyledKejminReport(
  sheets: SheetConfig[],
  fileName = 'KEJMIN_Styled_Report.xlsx'
) {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'KEJMIN Ops';
  workbook.created = new Date();

  const colors = {
    navy: 'FF1E3A8A',
    subBg: 'FFEFF6FF',
    zebra: 'FFF8FAFC',
    totalBg: 'FFDBEAFE',
    border: 'FFCBD5E1',
    redBg: 'FFFEE2E2',
    redText: 'FFB91C1C',
    orangeBg: 'FFFFEDD5',
    orangeText: 'FFC2410C',
    greenBg: 'FFDCFCE7',
    greenText: 'FF15803D',
  };

  for (const cfg of sheets) {
    const ws = workbook.addWorksheet(cfg.name, {
      views: [{ state: 'frozen', ySplit: 5, showGridLines: true }],
    });

    const colCount = Math.max(cfg.headers.length, 2);

    // 1. Title Banner (Row 1)
    ws.mergeCells(1, 1, 1, colCount);
    const titleCell = ws.getCell(1, 1);
    titleCell.value = cfg.title;
    titleCell.font = { name: 'Calibri', size: 14, bold: true, color: { argb: 'FFFFFFFF' } };
    titleCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: colors.navy } };
    titleCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
    ws.getRow(1).height = 32;

    // 2. Metadata & Filters (Rows 2 & 3)
    ws.mergeCells(2, 1, 2, colCount);
    const subCell = ws.getCell(2, 1);
    subCell.value = cfg.subtitle;
    subCell.font = { name: 'Calibri', size: 10, italic: true, color: { argb: 'FF1E293B' } };
    subCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: colors.subBg } };
    subCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
    ws.getRow(2).height = 20;

    ws.mergeCells(3, 1, 3, colCount);
    const filterCell = ws.getCell(3, 1);
    filterCell.value = cfg.filters;
    filterCell.font = { name: 'Calibri', size: 9.5, bold: true, color: { argb: 'FF334155' } };
    filterCell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: colors.subBg } };
    filterCell.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
    ws.getRow(3).height = 20;

    ws.getRow(4).height = 10; // Spacer row

    // 3. Table Header (Row 5)
    const headerRow = ws.getRow(5);
    headerRow.height = 26;
    cfg.headers.forEach((h, idx) => {
      const cell = headerRow.getCell(idx + 1);
      cell.value = h;
      cell.font = { name: 'Calibri', size: 10.5, bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: colors.navy } };
      cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
      cell.border = {
        top: { style: 'thin', color: { argb: colors.navy } },
        bottom: { style: 'medium', color: { argb: colors.navy } },
        left: { style: 'thin', color: { argb: 'FF3B82F6' } },
        right: { style: 'thin', color: { argb: 'FF3B82F6' } },
      };
    });

    if (cfg.rows.length > 0) {
      ws.autoFilter = {
        from: { row: 5, column: 1 },
        to: { row: 5, column: colCount },
      };
    }

    // 4. Data Rows + Conditional Formatting
    cfg.rows.forEach((rowData, rIdx) => {
      const row = ws.getRow(6 + rIdx);
      row.height = 22;
      const isTotal = cfg.hasTotalRow && rIdx === cfg.rows.length - 1;

      rowData.forEach((val, cIdx) => {
        const cell = row.getCell(cIdx + 1);
        cell.value = val;
        cell.font = {
          name: 'Calibri',
          size: 10,
          bold: isTotal || cIdx === 1,
          color: { argb: 'FF0F172A' },
        };

        let bg = isTotal ? colors.totalBg : rIdx % 2 === 1 ? colors.zebra : 'FFFFFFFF';
        let fg = 'FF0F172A';

        const strVal = String(val ?? '').trim();
        if (!isTotal) {
          if (['Overdue', 'Absent', 'No clock-out', '0%'].includes(strVal)) {
            bg = colors.redBg;
            fg = colors.redText;
            cell.font.bold = true;
          } else if (['In Progress', 'Late', 'Half day'].includes(strVal)) {
            bg = colors.orangeBg;
            fg = colors.orangeText;
            cell.font.bold = true;
          } else if (['Completed', 'Present', 'Working'].includes(strVal)) {
            bg = colors.greenBg;
            fg = colors.greenText;
            cell.font.bold = true;
          }
        }

        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: bg } };
        cell.font.color = { argb: fg };
        cell.alignment = {
          vertical: 'middle',
          horizontal: typeof val === 'number' || cIdx === 0 ? 'center' : 'left',
          wrapText: true,
        };
        cell.border = {
          top: { style: 'thin', color: { argb: colors.border } },
          bottom: { style: isTotal ? 'double' : 'thin', color: { argb: colors.border } },
          left: { style: 'thin', color: { argb: colors.border } },
          right: { style: 'thin', color: { argb: colors.border } },
        };
      });
    });

    // 5. Auto-Fit Column Widths
    ws.columns.forEach((col, i) => {
      let maxLen = cfg.headers[i]?.length || 12;
      cfg.rows.forEach((r) => {
        const len = String(r[i] ?? '').length;
        if (len > maxLen) maxLen = len;
      });
      col.width = Math.min(Math.max(maxLen + 5, 12), 48);
    });
  }

  const buffer = await workbook.xlsx.writeBuffer();
  const blob = new Blob([buffer], {
    type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  URL.revokeObjectURL(url);
}
