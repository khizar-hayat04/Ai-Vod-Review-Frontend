import { Component, Input } from '@angular/core';
import { CommonModule } from '@angular/common';
import { CoachImprovedStudent } from './coach-improvement.model';

interface ProgressChart {
  width: number;
  height: number;
  linePath: string;
  areaPath: string;
  points: Array<{ x: number; y: number; label: string; valueLabel: string }>;
  yMinLabel: string;
  yMaxLabel: string;
}

const CHART = {
  width: 320,
  height: 140,
  padLeft: 12,
  padRight: 12,
  padTop: 18,
  padBottom: 28,
} as const;

@Component({
  selector: 'app-improvement-graphs',
  standalone: true,
  imports: [CommonModule],
  templateUrl: './improvement-graphs.component.html',
  styleUrl: './improvement-graphs.component.css',
})
export class ImprovementGraphsComponent {
  @Input({ required: true }) students: CoachImprovedStudent[] = [];
  /** When true, prefer displayName over anonymized label. */
  @Input() named = false;
  @Input() emptyHint = 'No ranked-up students to show yet.';

  titleFor(student: CoachImprovedStudent): string {
    if (this.named) {
      return student.displayName?.trim() || 'Student';
    }
    return student.label?.trim() || 'Student';
  }

  chartFor(student: CoachImprovedStudent): ProgressChart {
    const before = student.baselineRankTier ?? 0;
    const after = student.currentRankTier ?? before;
    const min = Math.min(before, after);
    const max = Math.max(before, after);
    const span = Math.max(1, max - min);

    const plotW = CHART.width - CHART.padLeft - CHART.padRight;
    const plotH = CHART.height - CHART.padTop - CHART.padBottom;
    const baseY = CHART.padTop + plotH;

    const yFor = (tier: number) =>
      CHART.padTop + plotH * (1 - (tier - min) / span);

    const points = [
      {
        x: CHART.padLeft,
        y: yFor(before),
        label: 'Before',
        valueLabel: student.baselineRankLabel || `Tier ${before}`,
      },
      {
        x: CHART.padLeft + plotW,
        y: yFor(after),
        label: 'After',
        valueLabel: student.currentRankLabel || `Tier ${after}`,
      },
    ];

    const linePath = `M ${points[0].x} ${points[0].y} L ${points[1].x} ${points[1].y}`;
    const areaPath = `${linePath} L ${points[1].x} ${baseY} L ${points[0].x} ${baseY} Z`;

    return {
      width: CHART.width,
      height: CHART.height,
      linePath,
      areaPath,
      points,
      yMinLabel: student.baselineRankLabel || `T${before}`,
      yMaxLabel: student.currentRankLabel || `T${after}`,
    };
  }

  formatDelta(student: CoachImprovedStudent): string {
    const d = student.rankDelta ?? 0;
    return d > 0 ? `+${d} tiers` : `${d} tiers`;
  }

  formatKd(value: number | null | undefined): string {
    if (value == null || !Number.isFinite(value)) return '—';
    return value.toFixed(2);
  }

  formatWr(value: number | null | undefined): string {
    if (value == null || !Number.isFinite(value)) return '—';
    return `${Math.round(value)}%`;
  }

  kdDelta(student: CoachImprovedStudent): string | null {
    if (student.baselineKd == null || student.currentKd == null) return null;
    const d = student.currentKd - student.baselineKd;
    const sign = d > 0 ? '+' : '';
    return `${sign}${d.toFixed(2)} K/D`;
  }

  wrDelta(student: CoachImprovedStudent): string | null {
    if (student.baselineWinRate == null || student.currentWinRate == null) return null;
    const d = student.currentWinRate - student.baselineWinRate;
    const sign = d > 0 ? '+' : '';
    return `${sign}${Math.round(d)}% WR`;
  }
}
