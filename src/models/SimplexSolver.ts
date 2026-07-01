import { Variable } from './Variable';
import { SimplexResult } from './SimplexResult';

/**
 * Tipo de otimização do problema de Programação Linear (PL):
 * - MAX: maximizar a função objetivo (ex.: lucro)
 * - MIN: minimizar a função objetivo (ex.: custo)
 */
export type OptimizationType = 'MAX' | 'MIN';

/**
 * Sinal de uma restrição do modelo:
 * '<=' (restrição de recurso/capacidade),
 * '>=' (restrição de exigência mínima),
 * '=' (restrição de igualdade exata)
 */
export type ConstraintSign = '<=' | '>=' | '=';

/**
 * Representa uma restrição do modelo de PL na forma:
 *   coeffs · x  {sign}  rhs
 * Ex.: 2x1 + 3x2 <= 100
 */
export interface Constraint {
  coeffs: number[];
  sign: ConstraintSign;
  rhs: number;
}

/**
 * Snapshot de uma iteração do Método Simplex (usado para exibir
 * o passo a passo do tableau ao usuário, didaticamente).
 */
export interface Iteration {
  id: number;
  base: string[];       // nomes das variáveis básicas atuais (uma por linha)
  zRow: number[];        // linha Z (custos reduzidos) nesta iteração
  rows: number[][];       // linhas de restrições do tableau nesta iteração
  pivotRow?: number;     // linha pivô usada para chegar a esta iteração (se houver)
  pivotCol?: number;     // coluna pivô usada para chegar a esta iteração (se houver)
  enteringVar?: string;  // variável que entrou na base
  leavingVar?: string;   // variável que saiu da base
}

/**
 * SimplexSolver
 * ---------------------------------------------------------------------
 * Classe central do sistema: implementa o Método Simplex (via tableau,
 * com o Método Big M para tratar variáveis artificiais), além de:
 *  - Cálculo do problema Dual (Dualidade em PL);
 *  - Preços-sombra / análise de sensibilidade básica (via linha Z final);
 *  - Detecção de soluções múltiplas (custo reduzido zero em não-básica);
 *  - Geração de dados para o gráfico da região viável (caso 2 variáveis);
 *  - Programação Linear Inteira via Branch and Bound (DFS), com e sem
 *    montagem da árvore de ramificação para visualização.
 * ---------------------------------------------------------------------
 */
export class SimplexSolver {
  private type: OptimizationType;
  private numVars: number;
  private originalObjective: number[];
  private constraints: Constraint[];
  private variableNames: string[];

  // --- Estado interno do Tableau Simplex ---
  private tableau: number[][] = [];       // matriz do tableau (restrições + linha Z)
  private basicVars: number[] = [];       // índice da variável básica de cada linha
  private nonBasicVars: number[] = [];    // (não utilizado diretamente, mantido p/ referência futura)
  private colHeaders: string[] = [];      // nomes das colunas: x's, folgas, excessos, artificiais
  private iterations: Iteration[] = [];   // histórico de iterações para exibição passo a passo
  private M = 100000; // Valor de "M" grande do Método Big M (penaliza variáveis artificiais)

  constructor(
    type: OptimizationType,
    variableNames: string[],
    objective: number[],
    constraints: Constraint[]
  ) {
    this.type = type;
    this.variableNames = variableNames;
    this.numVars = variableNames.length;
    this.originalObjective = objective;
    this.constraints = constraints;
  }

  /**
 * Método principal do algoritmo Simplex.
 *
 * Esta função controla todo o processo de resolução do problema
 * de programação linear.
 */
  public solve(): SimplexResult {
    // 1) Constrói o tableau inicial.
    // Aqui o problema é convertido para a forma padrão,
    // adicionando variáveis de folga, excesso e artificiais
    // quando necessário.
    this.initializeTableau();

    // Assume inicialmente que o problema será resolvido.
    let status = 'Otimizado';
    try {
      // 2) Executa as iterações do Método Simplex.
        // Durante essas iterações o algoritmo escolhe
        // a variável que entra na base, a que sai da base
        // e realiza o pivoteamento.
      this.runSimplexIterations();
    } catch (e: any) {
      // Caso ocorra algum problema (ex.: solução inviável,
        // ilimitada ou número máximo de iterações),
        // o status recebe a mensagem do erro.
      status = e.message;
    }

    // Verificação de Inviabilidade: se após otimizar ainda existe
    // variável artificial positiva na base, significa que o Big M
    // não conseguiu "expulsar" essa variável artificial — logo o
    // problema original (sem artificiais) não tem solução viável.
    if (status === 'Otimizado') {
      const artificialIndices = this.colHeaders
        .map((h, i) => h.startsWith('A') ? i : -1)
        .filter(i => i !== -1);

      if (artificialIndices.length > 0) {
        const hasPositiveArtificial = artificialIndices.some(aIdx => {
          const rowIdx = this.basicVars.indexOf(aIdx);
          if (rowIdx !== -1) {
            const val = this.tableau[rowIdx][this.tableau[0].length - 1];
            return val > 1e-5;
          }
          return false;
        });

        if (hasPositiveArtificial) {
          status = 'Inviável';
        }
      }
    }

    // 3) Obtém o valor ótimo da função objetivo, os valores das
    // variáveis de decisão na solução ótima, e os preços-sombra
    // (sensibilidade em relação ao RHS de cada restrição).
    const zValue = this.getZValue();
    const variables = this.getVariableValues();
    const shadowPrices = this.getShadowPrices();

    // Verificação de Múltiplas Soluções Ótimas (Análise de Sensibilidade):
    // se alguma variável não-básica tem custo reduzido (linha Z) igual
    // a zero, existe pelo menos uma solução ótima alternativa — a
    // função objetivo é "paralela" a uma aresta da região viável.
    let multipleSolutions = false;
    let alternativeSolutions: Variable[][] | undefined = undefined;

    if (status === 'Otimizado') {
      const zRow = this.tableau[this.tableau.length - 1];
      // Verifica variáveis não-básicas com custo reduzido igual a zero
      const nonBasicZeroReducedCost = this.colHeaders.map((header, colIdx) => {
        // Ignora variáveis que já estão na base
        if (this.basicVars.includes(colIdx)) return -1;
        // Ignora a coluna do RHS
        if (colIdx === this.tableau[0].length - 1) return -1;
        // Verifica custo reduzido (tolerância 1e-5)
        if (Math.abs(zRow[colIdx]) < 1e-5) return colIdx;
        return -1;
      }).filter(idx => idx !== -1);

      if (nonBasicZeroReducedCost.length > 0) {
        multipleSolutions = true;
        // Calcula uma solução alternativa: clona o solver no estado
        // final e faz um pivoteamento extra trazendo essa variável
        // "empatada" para a base, obtendo outro vértice ótimo (mesmo Z).
        try {
          const altSolver = this.clone();
          const enteringCol = nonBasicZeroReducedCost[0];
          // Teste da razão mínima para achar a linha que sai da base
          let leavingRow = -1;
          let minRatio = Infinity;
          for (let i = 0; i < altSolver.tableau.length - 1; i++) {
            const rhs = altSolver.tableau[i][altSolver.tableau[0].length - 1];
            const coeff = altSolver.tableau[i][enteringCol];
            if (coeff > 1e-5) {
              const ratio = rhs / coeff;
              if (ratio < minRatio) {
                minRatio = ratio;
                leavingRow = i;
              }
            }
          }
          if (leavingRow !== -1) {
            altSolver.pivot(leavingRow, enteringCol);
            altSolver.basicVars[leavingRow] = enteringCol;
            alternativeSolutions = [altSolver.getVariableValues()];
          }
        } catch (e) {
          console.warn("Failed to calculate alternative solution", e);
        }
      }
    }

    return {
      status,
      zValue,
      variables,
      shadowPrices,
      iterations: this.iterations,
      colHeaders: [...this.colHeaders],
      isMock: false,
      // Só gera dados para o gráfico 2D quando o modelo tem exatamente
      // 2 variáveis de decisão (região viável e reta objetivo plotáveis)
      graphData: this.numVars === 2 ? this.getGraphData() : null,
      multipleSolutions,
      alternativeSolutions
    };
  }

  /**
   * Cria uma cópia independente do solver, preservando o estado atual
   * do tableau e da base. Usado para "ramificar" a partir de um ponto
   * ótimo já calculado (ex.: ao buscar soluções alternativas) sem
   * afetar o solver original.
   */
  private clone(): SimplexSolver {
    const newSolver = new SimplexSolver(this.type, [...this.variableNames], [...this.originalObjective], this.constraints.map(c => ({ ...c, coeffs: [...c.coeffs] })));
    newSolver.tableau = this.tableau.map(row => [...row]);
    newSolver.basicVars = [...this.basicVars];
    newSolver.colHeaders = [...this.colHeaders];
    newSolver.iterations = [];
    return newSolver;
  }

  /**
   * Monta o tableau inicial do Simplex, convertendo o problema para a
   * "forma padrão" (Ax = b, x >= 0):
   *  - Restrições '<=' recebem variável de folga (S) com coeficiente +1;
   *  - Restrições '>=' recebem variável de excesso (E, coef. -1) e uma
   *    variável artificial (A, coef. +1) para garantir base inicial viável;
   *  - Restrições '=' recebem apenas variável artificial (A).
   * Se o problema é de MIN, internamente é convertido para MAX(-Z),
   * já que o algoritmo Simplex aqui está implementado para maximização.
   * Variáveis artificiais são penalizadas na linha Z pelo Método Big M
   * (coeficiente M), forçando-as a sair da base durante as iterações.
   */
  private initializeTableau() {
    // Forma Padrão
    // Maximizar Z = c*x
    // sujeito a A*x = b, x >= 0

    // Se for MIN, converte para MAX: Min Z <=> Max -Z
    const objCoeffs = this.type === 'MIN'
      ? this.originalObjective.map(c => -c)
      : [...this.originalObjective];

    let numSlack = 0;
    let numSurplus = 0;
    let numArtificial = 0;

    // Conta quantas variáveis extras (folga/excesso/artificial) são
    // necessárias, de acordo com o sinal de cada restrição
    this.constraints.forEach(c => {
      if (c.sign === '<=') numSlack++;
      else if (c.sign === '>=') { numSurplus++; numArtificial++; }
      else if (c.sign === '=') numArtificial++;
    });

    const totalCols = this.numVars + numSlack + numSurplus + numArtificial + 1; // +1 para o RHS

    this.colHeaders = [...this.variableNames];

    // Nomeia as colunas de Folga (S), Excesso (E) e Artificial (A)
    let sCount = 1, aCount = 1;
    for (let i = 0; i < numSlack; i++) this.colHeaders.push(`S${sCount++}`);
    for (let i = 0; i < numSurplus; i++) this.colHeaders.push(`E${sCount++}`); // E = Excesso ("Excess"/Surplus)
    for (let i = 0; i < numArtificial; i++) this.colHeaders.push(`A${aCount++}`);

    // Inicializa a matriz do tableau com zeros
    // (linhas = restrições + 1 linha extra para a função objetivo Z)
    const numRows = this.constraints.length + 1; // + linha Z
    this.tableau = Array(numRows).fill(0).map(() => Array(totalCols).fill(0));
    this.basicVars = Array(this.constraints.length).fill(-1);

    let colIdx = this.numVars;
    let artificialIndices: number[] = [];

    // Preenche cada linha de restrição
    this.constraints.forEach((c, rIdx) => {
      // Coeficientes das variáveis de decisão originais
      for (let j = 0; j < this.numVars; j++) {
        this.tableau[rIdx][j] = c.coeffs[j];
      }

      // Lado direito (RHS / recurso disponível da restrição)
      this.tableau[rIdx][totalCols - 1] = c.rhs;

      // Adiciona a(s) variável(is) auxiliar(es) conforme o sinal da restrição
      if (c.sign === '<=') {
        this.tableau[rIdx][colIdx] = 1; // Folga entra na base inicial (viável de imediato)
        this.basicVars[rIdx] = colIdx;
        colIdx++;
      } else if (c.sign === '>=') {
        this.tableau[rIdx][colIdx] = -1; // Excesso (subtrai o que passou do mínimo exigido)
        colIdx++;
        this.tableau[rIdx][colIdx] = 1; // Artificial entra na base (pois excesso sozinho não serve de base viável)
        this.basicVars[rIdx] = colIdx;
        artificialIndices.push(colIdx);
        colIdx++;
      } else if (c.sign === '=') {
        this.tableau[rIdx][colIdx] = 1; // Artificial é a única forma de ter base viável em igualdade
        this.basicVars[rIdx] = colIdx;
        artificialIndices.push(colIdx);
        colIdx++;
      }
    });

    // Preenche a Linha Z (última linha)
    // Z - c1x1 - c2x2 ... = 0
    // Por isso os coeficientes entram com sinal negativo
    for (let j = 0; j < this.numVars; j++) {
      this.tableau[numRows - 1][j] = -objCoeffs[j];
    }

    // Método Big M para as variáveis artificiais:
    // Penaliza fortemente qualquer variável artificial na função
    // objetivo (coeficiente +M), para que o Simplex tenha incentivo
    // máximo a "expulsá-las" da base o quanto antes.
    if (artificialIndices.length > 0) {
      artificialIndices.forEach(aIdx => {
        // Adiciona M na linha Z na coluna da variável artificial
        // Max Z = cx - M*A  => Z - cx + M*A = 0. Logo o coeficiente é +M.
        this.tableau[numRows - 1][aIdx] = this.M;

        // Elimina o M da linha Z nas colunas onde a artificial é básica
        // (mantém a forma canônica do tableau: coluna básica = vetor unitário)
        const rowIdx = this.basicVars.indexOf(aIdx);
        if (rowIdx !== -1) {
          const pivotRow = this.tableau[rowIdx];
          const factor = this.M;
          for (let j = 0; j < totalCols; j++) {
            this.tableau[numRows - 1][j] -= factor * pivotRow[j];
          }
        }
      });
    }

    // Registra o tableau inicial (iteração 0) para exibição passo a passo
    this.recordIteration();
  }

  /**
   * Núcleo do Método Simplex: repete o ciclo
   *  1) Teste de otimalidade (existe coluna com custo reduzido negativo na linha Z?)
   *  2) Teste da razão mínima (qual linha sai da base, sem violar viabilidade?)
   *  3) Pivoteamento (atualiza o tableau trazendo a nova variável para a base)
   * até não haver mais melhoria possível (solução ótima) ou detectar
   * problema ilimitado / não convergência.
   */
  private runSimplexIterations() {
    const maxIterations = 100;
    let iterCount = 0;

    while (iterCount < maxIterations) {
      // 1. Teste de Otimalidade: procura o coeficiente mais negativo
      // na linha Z. Se não houver nenhum negativo, a solução é ótima.
      const zRow = this.tableau[this.tableau.length - 1];
      let enteringCol = -1;
      let minVal = -1e-9; // Tolerância numérica

      // Encontra o coeficiente mais negativo (variável que mais melhora Z ao entrar na base)
      for (let j = 0; j < zRow.length - 1; j++) { // Exclui o RHS
        if (zRow[j] < minVal) {
          minVal = zRow[j];
          enteringCol = j;
        }
      }

      if (enteringCol === -1) {
        break; // Nenhum custo reduzido negativo → solução ótima alcançada
      }

      // 2. Teste da Razão Mínima (define a Variável que Sai da base)
      // Garante que a nova solução básica continue viável (x >= 0)
      let leavingRow = -1;
      let minRatio = Infinity;

      for (let i = 0; i < this.tableau.length - 1; i++) { // Exclui a linha Z
        const rhs = this.tableau[i][this.tableau[0].length - 1];
        const coeff = this.tableau[i][enteringCol];

        if (coeff > 1e-9) {
          const ratio = rhs / coeff;
          if (ratio < minRatio) {
            minRatio = ratio;
            leavingRow = i;
          }
        }
      }

      if (leavingRow === -1) {
        // Nenhuma linha limita o crescimento da variável entrante:
        // a função objetivo cresce indefinidamente → problema ilimitado
        throw new Error("Solução Ilimitada");
      }

      // 3. Pivoteamento: recalcula todo o tableau em torno do elemento pivô
      this.pivot(leavingRow, enteringCol);

      // Atualiza qual variável passa a ser básica nesta linha
      this.basicVars[leavingRow] = enteringCol;

      // Guarda o snapshot desta iteração para exibição do passo a passo
      this.recordIteration(enteringCol, leavingRow);
      iterCount++;
    }

    if (iterCount >= maxIterations) {
      throw new Error("Não convergiu (Max Iterações)");
    }
  }

  /**
   * Operação de pivoteamento do Simplex (eliminação de Gauss-Jordan
   * em torno do elemento pivô): normaliza a linha pivô (divide pelo
   * elemento pivô, tornando-o 1) e zera a coluna pivô em todas as
   * outras linhas (inclusive a linha Z), mantendo o tableau na forma canônica.
   */
  private pivot(pivotRowIdx: number, pivotColIdx: number) {
    const numRows = this.tableau.length;
    const numCols = this.tableau[0].length;

    const pivotElement = this.tableau[pivotRowIdx][pivotColIdx];

    // Normaliza a linha pivô (elemento pivô passa a valer 1)
    for (let j = 0; j < numCols; j++) {
      this.tableau[pivotRowIdx][j] /= pivotElement;
    }

    // Elimina a coluna pivô nas demais linhas (inclusive linha Z)
    for (let i = 0; i < numRows; i++) {
      if (i !== pivotRowIdx) {
        const factor = this.tableau[i][pivotColIdx];
        for (let j = 0; j < numCols; j++) {
          this.tableau[i][j] -= factor * this.tableau[pivotRowIdx][j];
        }
      }
    }
  }

  /**
   * Registra um "retrato" (snapshot) do tableau no momento atual,
   * usado somente para fins de exibição didática do passo a passo
   * do Simplex na interface (não afeta o cálculo).
   */
  private recordIteration(enteringCol?: number, leavingRow?: number) {
    const zRow = [...this.tableau[this.tableau.length - 1]];
    const rows = this.tableau.slice(0, this.tableau.length - 1).map(row => [...row]);
    const base = this.basicVars.map(idx => this.colHeaders[idx]);
    let enteringVar = enteringCol !== undefined ? this.colHeaders[enteringCol] : undefined;
    let leavingVar = leavingRow !== undefined ? this.colHeaders[this.basicVars[leavingRow]] : undefined;

    this.iterations.push({
      id: this.iterations.length + 1,
      base,
      zRow,
      rows,
      pivotRow: leavingRow,
      pivotCol: enteringCol,
      enteringVar,
      leavingVar
    });
  }

  /**
   * Extrai o valor ótimo de Z do tableau final. Como problemas de MIN
   * foram internamente resolvidos como Max(-Z), o sinal é invertido
   * de volta antes de retornar ao usuário.
   */
  private getZValue(): number {
    let z = this.tableau[this.tableau.length - 1][this.tableau[0].length - 1];
    return this.type === 'MIN' ? -z : z;
  }

  /**
   * Lê, para cada variável de decisão original, o valor que ela assume
   * na solução ótima: se a variável está na base, seu valor é o RHS da
   * linha correspondente; se está fora da base (não-básica), vale 0.
   */
  private getVariableValues(): Variable[] {
    const values = this.variableNames.map((name, i) => {
      const rowIdx = this.basicVars.indexOf(i);
      if (rowIdx !== -1) {
        return {
          id: i + 1,
          name,
          description: '',
          value: this.tableau[rowIdx][this.tableau[0].length - 1]
        };
      }
      return { id: i + 1, name, description: '', value: 0 };
    });
    return values;
  }

  /**
   * Análise de Sensibilidade — Preços-Sombra (Shadow Prices):
   * indicam o quanto o valor ótimo de Z mudaria se o RHS (recurso
   * disponível) de cada restrição fosse aumentado em uma unidade.
   * São lidos diretamente da linha Z final, na coluna da variável
   * de folga/excesso associada a cada restrição (interpretação
   * clássica da dualidade: preço-sombra = valor da variável dual).
   */
  private getShadowPrices(): number[] {
    const shadowPrices: number[] = [];
    let colIdx = this.numVars;

    this.constraints.forEach(c => {
      if (c.sign === '<=') {
        let val = this.tableau[this.tableau.length - 1][colIdx];
        shadowPrices.push(this.type === 'MIN' ? -val : val);
        colIdx++;
      } else if (c.sign === '>=') {
        let val = this.tableau[this.tableau.length - 1][colIdx];
        shadowPrices.push(this.type === 'MIN' ? -val : -val);
        colIdx += 2; // pula tanto a coluna de excesso quanto a artificial
      } else {
        let val = this.tableau[this.tableau.length - 1][colIdx];
        shadowPrices.push(this.type === 'MIN' ? -val : val);
        colIdx++;
      }
    });

    return shadowPrices;
  }

  /**
   * Monta os dados necessários para desenhar graficamente o problema
   * (método gráfico da PL), disponível apenas quando há exatamente
   * 2 variáveis de decisão:
   *  - retas de cada restrição (incluindo x>=0 e y>=0);
   *  - vértices da região viável (interseções de retas que satisfazem
   *    todas as restrições simultaneamente);
   *  - a reta da função objetivo passando pelo ponto ótimo;
   *  - o próprio ponto ótimo encontrado pelo Simplex.
   */
  private getGraphData() {
    if (this.numVars !== 2) return null;

    const lines = [
      ...this.constraints.map((c, i) => ({
        a: c.coeffs[0],
        b: c.coeffs[1],
        rhs: c.rhs,
        sign: c.sign,
        name: `R${i + 1}`,
        color: this.getConstraintColor(i),
        equation: `${c.coeffs[0]}x + ${c.coeffs[1]}y ${c.sign} ${c.rhs}`
      })),
      // Restrições implícitas de não-negatividade (x >= 0 e y >= 0)
      { a: 1, b: 0, rhs: 0, sign: '>=' as ConstraintSign, name: 'x >= 0', color: '#cbd5e1', equation: 'x >= 0' },
      { a: 0, b: 1, rhs: 0, sign: '>=' as ConstraintSign, name: 'y >= 0', color: '#cbd5e1', equation: 'y >= 0' }
    ];

    const points: { x: number, y: number }[] = [];

    // Calcula todas as interseções par a par entre as retas e mantém
    // apenas as que são pontos viáveis (satisfazem todas as restrições)
    // — esses são os vértices da região viável (candidatos a ótimo)
    for (let i = 0; i < lines.length; i++) {
      for (let j = i + 1; j < lines.length; j++) {
        const l1 = lines[i];
        const l2 = lines[j];
        const det = l1.a * l2.b - l1.b * l2.a;
        if (Math.abs(det) < 1e-10) continue; // retas paralelas, sem interseção única
        const x = (l1.rhs * l2.b - l1.b * l2.rhs) / det;
        const y = (l1.a * l2.rhs - l1.rhs * l2.a) / det;
        if (this.isFeasible(x, y)) {
          if (!points.some(p => Math.abs(p.x - x) < 0.001 && Math.abs(p.y - y) < 0.001)) {
            points.push({ x, y });
          }
        }
      }
    }

    // Ordena os vértices da região viável em sentido angular (a partir
    // do centroide), para que o polígono desenhado saia sem "cruzamentos"
    if (points.length > 0) {
      const cx = points.reduce((s, p) => s + p.x, 0) / points.length;
      const cy = points.reduce((s, p) => s + p.y, 0) / points.length;
      points.sort((a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
    }

    const optimalVars = this.getVariableValues();
    const optimalPoint = {
      x: optimalVars[0]?.value || 0,
      y: optimalVars[1]?.value || 0,
      value: this.getZValue()
    };

    // Define um limite de escala para o gráfico com base nos pontos
    // encontrados e no ponto ótimo, garantindo boa visualização
    const maxX = points.length > 0 ? Math.max(...points.map(p => p.x)) : 0;
    const maxY = points.length > 0 ? Math.max(...points.map(p => p.y)) : 0;
    const limitX = Math.max(maxX, optimalPoint.x, 10) * 1.5;
    const limitY = Math.max(maxY, optimalPoint.y, 10) * 1.5;
    const limit = Math.max(limitX, limitY);

    // Gera os segmentos de reta de cada restrição, recortados dentro
    // dos limites do gráfico, para exibição visual
    const constraintLines = this.constraints.map((c, i) => {
      const a = c.coeffs[0];
      const b = c.coeffs[1];
      const rhs = c.rhs;
      const linePoints: { x: number, y: number }[] = [];
      if (Math.abs(b) > 1e-10) {
        const y0 = rhs / b;
        if (y0 >= -1 && y0 <= limit * 1.5) linePoints.push({ x: 0, y: y0 });
        const yLimit = (rhs - a * limit) / b;
        if (yLimit >= -1 && yLimit <= limit * 1.5) linePoints.push({ x: limit, y: yLimit });
      }
      if (Math.abs(a) > 1e-10) {
        const x0 = rhs / a;
        if (x0 >= -1 && x0 <= limit * 1.5) linePoints.push({ x: x0, y: 0 });
        const xLimit = (rhs - b * limit) / a;
        if (xLimit >= -1 && xLimit <= limit * 1.5) linePoints.push({ x: xLimit, y: limit });
      }
      linePoints.sort((p1, p2) => p1.x - p2.x);
      return {
        name: `R${i + 1}`,
        points: linePoints,
        color: this.getConstraintColor(i),
        equation: `${Number(a).toFixed(2).replace(/\.00$/, '')}x + ${Number(b).toFixed(2).replace(/\.00$/, '')}y ${c.sign} ${Number(rhs).toFixed(2).replace(/\.00$/, '')}`
      };
    });

    // Gera a reta da função objetivo passando pelo valor ótimo de Z,
    // para mostrar visualmente onde ela "toca" a região viável
    const zVal = this.getZValue();
    const c1 = this.originalObjective[0];
    const c2 = this.originalObjective[1];
    const objLinePoints: { x: number, y: number }[] = [];
    if (Math.abs(c2) > 1e-10) {
      const y0 = zVal / c2;
      if (y0 >= -limit && y0 <= limit * 1.5) objLinePoints.push({ x: 0, y: y0 });
      const yLimit = (zVal - c1 * limit) / c2;
      if (yLimit >= -limit && yLimit <= limit * 1.5) objLinePoints.push({ x: limit, y: yLimit });
    }
    if (Math.abs(c1) > 1e-10) {
      const x0 = zVal / c1;
      if (x0 >= -limit && x0 <= limit * 1.5) objLinePoints.push({ x: x0, y: 0 });
      const xLimit = (zVal - c2 * limit) / c1;
      if (xLimit >= -limit && xLimit <= limit * 1.5) objLinePoints.push({ x: xLimit, y: limit });
    }
    objLinePoints.sort((p1, p2) => p1.x - p2.x);

    const objectiveLine = {
      name: 'Função Objetivo',
      points: objLinePoints,
      color: '#000000',
      equation: `${c1}x + ${c2}y = ${Number(zVal).toFixed(2)}`
    };

    return {
      feasibleRegion: points,
      constraints: constraintLines,
      objectiveLine,
      optimalPoint
    };
  }

  /**
   * Verifica se o ponto (x, y) satisfaz todas as restrições do modelo
   * (incluindo x >= 0, y >= 0), usado para filtrar quais interseções
   * de retas são de fato vértices da região viável.
   */
  private isFeasible(x: number, y: number): boolean {
    const tol = 1e-5;
    if (x < -tol || y < -tol) return false;
    return this.constraints.every(c => {
      const val = c.coeffs[0] * x + c.coeffs[1] * y;
      if (c.sign === '<=') return val <= c.rhs + tol;
      if (c.sign === '>=') return val >= c.rhs - tol;
      if (c.sign === '=') return Math.abs(val - c.rhs) < tol;
      return true;
    });
  }

  /** Cor fixa por índice de restrição, apenas para diferenciação visual no gráfico. */
  private getConstraintColor(index: number): string {
    const colors = ['#ef4444', '#3b82f6', '#f59e0b', '#8b5cf6', '#ec4899', '#06b6d4'];
    return colors[index % colors.length];
  }

  // =======================================================================
  // --- PROBLEMA DUAL ---
  // Todo problema de PL (Primal) possui um problema Dual associado.
  // A Dualidade é usada para: obter os preços-sombra de forma alternativa,
  // interpretar economicamente as restrições, e verificar otimalidade
  // (Teorema da Dualidade Forte: Z_primal* = Z_dual* no ótimo).
  // Regras de conversão Primal -> Dual implementadas abaixo:
  //  - Restrições do primal viram variáveis do dual (uma para cada);
  //  - Variáveis do primal viram restrições do dual (uma para cada);
  //  - RHS do primal vira coeficientes da função objetivo do dual;
  //  - Coeficientes da função objetivo do primal viram RHS do dual;
  //  - A matriz de coeficientes é transposta.
  // =======================================================================
  public getDual(): any {
    const dualType = this.type === 'MAX' ? 'MIN' : 'MAX';
    const numDualVars = this.constraints.length;
    const numDualConstraints = this.numVars;

    // Variáveis Duais (y1, y2, ...), uma por restrição do primal.
    // O sinal (>= 0, <= 0, Livre) depende da combinação entre o tipo
    // do primal (MAX/MIN) e o sinal da restrição original, seguindo
    // as regras clássicas de construção do dual.
    const dualVariables = this.constraints.map((c, i) => {
      let sign = '>= 0';
      if (this.type === 'MAX') {
        if (c.sign === '<=') sign = '>= 0';
        else if (c.sign === '>=') sign = '<= 0';
        else sign = 'Livre';
      } else { // Primal MIN
        if (c.sign === '>=') sign = '>= 0';
        else if (c.sign === '<=') sign = '<= 0';
        else sign = 'Livre';
      }
      return { name: `y${i + 1}`, sign };
    });

    // Restrições Duais: obtidas transpondo a matriz de coeficientes A
    // do primal (uma restrição dual para cada variável primal)
    const dualConstraints = [];
    for (let j = 0; j < this.numVars; j++) {
      const coeffs = [];
      for (let i = 0; i < this.constraints.length; i++) {
        coeffs.push(this.constraints[i].coeffs[j]);
      }
      // O RHS da restrição dual é o coeficiente da variável no objetivo primal
      const rhs = this.originalObjective[j];

      const sign = this.type === 'MAX' ? '>=' : '<=';

      dualConstraints.push({ coeffs, sign, rhs });
    }

    return {
      type: dualType,
      variables: dualVariables,
      constraints: dualConstraints,
      // Os coeficientes da função objetivo dual são os RHS's do primal
      objective: this.constraints.map(c => c.rhs)
    };
  }

  // =======================================================================
  // --- PROGRAMAÇÃO LINEAR INTEIRA (Branch and Bound) ---
  // Resolve variantes do problema onde as variáveis de decisão precisam
  // ser inteiras. Estratégia: Branch and Bound com busca em profundidade
  // (DFS, pilha LIFO) e regra de ramificação pela "Variável Mais
  // Fracionária" (a mais próxima de 0.5 de distância do inteiro mais
  // próximo). A cada nó, resolve-se a relaxação linear (Simplex comum);
  // se a solução já é inteira, é candidata a melhor solução; senão,
  // ramifica-se em dois subproblemas (piso e teto da variável fracionária).
  // =======================================================================
  public solveInteger(): SimplexResult | null {
    // Pilha para DFS (Last-In-First-Out)
    const stack: { constraints: Constraint[], zBound: number }[] = [];
    stack.push({ constraints: this.constraints, zBound: Infinity });

    let bestIntegerSolution: SimplexResult | null = null;
    let bestIntegerZ = this.type === 'MAX' ? -Infinity : Infinity;
    const maxIterations = 5000;
    let iter = 0;

    while (stack.length > 0 && iter < maxIterations) {
      iter++;
      const current = stack.pop()!; // DFS: retira do topo da pilha

      // Resolve a relaxação linear do subproblema atual (sem exigir inteiros)
      const solver = new SimplexSolver(this.type, this.variableNames, this.originalObjective, current.constraints);
      let result;
      try {
        result = solver.solve();
      } catch (e) {
        continue; // Nó inviável: descarta este ramo
      }

      if (result.status !== 'Otimizado') continue;

      // Poda por Limitante (Bounding): se este nó já não pode superar
      // a melhor solução inteira encontrada até agora, é descartado
      // sem necessidade de explorar seus filhos
      if (this.type === 'MAX' && result.zValue <= bestIntegerZ) continue;
      if (this.type === 'MIN' && result.zValue >= bestIntegerZ) continue;

      // Verifica se a solução da relaxação já é inteira em todas as variáveis
      const nonIntegerVars = result.variables.filter(v => {
        const val = v.value || 0;
        return Math.abs(val - Math.round(val)) > 1e-5;
      });

      if (nonIntegerVars.length === 0) {
        // Solução Inteira encontrada: atualiza a melhor conhecida, se for melhor
        if (this.type === 'MAX' && result.zValue > bestIntegerZ) {
          bestIntegerZ = result.zValue;
          bestIntegerSolution = result;
        } else if (this.type === 'MIN' && result.zValue < bestIntegerZ) {
          bestIntegerZ = result.zValue;
          bestIntegerSolution = result;
        }
      } else {
        // Ramificação (Branching)
        // Regra: Variável Mais Fracionária (mais próxima de 0.5)
        let branchVar = nonIntegerVars[0];
        let maxFrac = -1;

        nonIntegerVars.forEach(v => {
          const val = v.value || 0;
          const frac = Math.abs(val - Math.round(val));
          if (frac > maxFrac) {
            maxFrac = frac;
            branchVar = v;
          }
        });

        const val = branchVar.value || 0;
        const varIndex = branchVar.id - 1;
        const floorVal = Math.floor(val);
        const ceilVal = Math.ceil(val);

        // Cria os dois subproblemas (ramos) filhos
        // Ramo 1: x <= piso(val)  → elimina a parte fracionária "acima"
        const c1: Constraint = {
          coeffs: Array(this.numVars).fill(0),
          sign: '<=',
          rhs: floorVal
        };
        c1.coeffs[varIndex] = 1;

        // Ramo 2: x >= teto(val) → elimina a parte fracionária "abaixo"
        const c2: Constraint = {
          coeffs: Array(this.numVars).fill(0),
          sign: '>=',
          rhs: ceilVal
        };
        c2.coeffs[varIndex] = 1;

        stack.push({ constraints: [...current.constraints, c1], zBound: result.zValue });
        stack.push({ constraints: [...current.constraints, c2], zBound: result.zValue });
      }
    }

    // Quando há gráfico 2D disponível, adiciona também o ponto ótimo
    // inteiro encontrado, para comparação visual com o ótimo contínuo
    if (bestIntegerSolution && bestIntegerSolution.graphData && this.numVars === 2) {
      const intVars = bestIntegerSolution.variables;
      bestIntegerSolution.graphData.integerOptimalPoint = {
        x: intVars[0]?.value || 0,
        y: intVars[1]?.value || 0,
        value: bestIntegerSolution.zValue
      };
    }

    return bestIntegerSolution;
  }

  // =======================================================================
  // --- BRANCH AND BOUND COM ÁRVORE DE RAMIFICAÇÃO ---
  // Mesma lógica de solveInteger(), porém também monta e retorna a
  // árvore completa de nós explorados (com status: inteiro, podado,
  // inviável ou ramificado) para fins de visualização didática do
  // processo de Branch and Bound passo a passo.
  // =======================================================================
  public solveIntegerWithTree(): { result: SimplexResult | null; nodes: import('./SimplexResult').BranchNode[] } {
    const nodes: import('./SimplexResult').BranchNode[] = [];
    let nodeId = 0;

    type StackItem = {
      constraints: Constraint[];
      parentId: number | null;
      depth: number;
      branchVar?: string;
      branchDir?: '<=' | '>=';
      branchVal?: number;
    };

    const stack: StackItem[] = [
      { constraints: this.constraints, parentId: null, depth: 0 }
    ];

    let bestResult: SimplexResult | null = null;
    let bestZ = this.type === 'MAX' ? -Infinity : Infinity;
    const MAX_NODES = 200; // limite de segurança para não estourar memória/tempo

    while (stack.length > 0 && nodes.length < MAX_NODES) {
      const current = stack.pop()!;
      const id = nodeId++;

      // Resolve a relaxação linear deste nó da árvore
      const solver = new SimplexSolver(
        this.type, this.variableNames, this.originalObjective, current.constraints
      );
      let result: SimplexResult;
      try {
        result = solver.solve();
      } catch {
        // Nó inviável: registrado na árvore, mas sem filhos
        nodes.push({ id, parentId: current.parentId, depth: current.depth, branchVar: current.branchVar, branchDir: current.branchDir, branchVal: current.branchVal, status: 'infeasible' });
        continue;
      }

      if (result.status !== 'Otimizado') {
        nodes.push({ id, parentId: current.parentId, depth: current.depth, branchVar: current.branchVar, branchDir: current.branchDir, branchVal: current.branchVal, status: 'infeasible' });
        continue;
      }

      // Poda: nó pior que a melhor solução inteira já encontrada
      const isBetter = this.type === 'MAX' ? result.zValue > bestZ : result.zValue < bestZ;
      if (!isBetter && bestResult !== null) {
        nodes.push({ id, parentId: current.parentId, depth: current.depth, branchVar: current.branchVar, branchDir: current.branchDir, branchVal: current.branchVal, status: 'pruned', zValue: result.zValue });
        continue;
      }

      const fracVars = result.variables.filter(v => Math.abs((v.value ?? 0) - Math.round(v.value ?? 0)) > 1e-5);

      const nodeVarValues = result.variables.map(v => ({ name: v.name, value: v.value ?? 0 }));

      if (fracVars.length === 0) {
        // Nó com solução inteira: atualiza a melhor solução global
        bestZ = result.zValue;
        bestResult = result;
        nodes.push({ id, parentId: current.parentId, depth: current.depth, branchVar: current.branchVar, branchDir: current.branchDir, branchVal: current.branchVal, status: 'integer', zValue: result.zValue, varValues: nodeVarValues });
      } else {
        // Nó ramificado: registra e cria os dois filhos (piso/teto)
        nodes.push({ id, parentId: current.parentId, depth: current.depth, branchVar: current.branchVar, branchDir: current.branchDir, branchVal: current.branchVal, status: 'branched', zValue: result.zValue, varValues: nodeVarValues });

        // Escolhe a variável mais fracionária para ramificar
        let pick = fracVars[0];
        fracVars.forEach(v => {
          const f = Math.abs((v.value ?? 0) - Math.round(v.value ?? 0));
          if (f > Math.abs((pick.value ?? 0) - Math.round(pick.value ?? 0))) pick = v;
        });

        const val = pick.value ?? 0;
        const vi = pick.id - 1;
        const lo = Math.floor(val);
        const hi = Math.ceil(val);

        const cLo: Constraint = { coeffs: Array(this.numVars).fill(0), sign: '<=', rhs: lo };
        cLo.coeffs[vi] = 1;
        const cHi: Constraint = { coeffs: Array(this.numVars).fill(0), sign: '>=', rhs: hi };
        cHi.coeffs[vi] = 1;

        stack.push({ constraints: [...current.constraints, cLo], parentId: id, depth: current.depth + 1, branchVar: pick.name, branchDir: '<=', branchVal: lo });
        stack.push({ constraints: [...current.constraints, cHi], parentId: id, depth: current.depth + 1, branchVar: pick.name, branchDir: '>=', branchVal: hi });
      }
    }

    // Marca também o ponto ótimo inteiro no gráfico, quando aplicável (2 variáveis)
    if (bestResult?.graphData && this.numVars === 2) {
      bestResult.graphData.integerOptimalPoint = {
        x: bestResult.variables[0]?.value ?? 0,
        y: bestResult.variables[1]?.value ?? 0,
        value: bestResult.zValue
      };
    }

    return { result: bestResult, nodes };
  }
}