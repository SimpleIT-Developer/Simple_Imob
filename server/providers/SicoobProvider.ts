import fs from 'fs';
import path from 'path';
import https from 'https';
import axios from 'axios';
import crypto from 'crypto';
import forge from 'node-forge';
import { storage } from '../storage';

const SICOOB_AUTH_URL = "https://auth.sicoob.com.br/auth/realms/cooperado/protocol/openid-connect/token";
const SICOOB_API_URL = "https://api.sicoob.com.br/cobranca-bancaria/v3/boletos";
// Client ID do aplicativo no portal developers.sicoob.com.br. Configurável pelo
// secret SICOOB_CLIENT_ID (o aplicativo "API SISTEMA" original, 4e49d786-…,
// foi inativado pelo Sicoob em 12/2026 por falta de IPs de segurança).
const DEFAULT_CLIENT_ID = "9b9bfc7a-2611-42e7-8a0d-4ce66b1b528f";
const getClientId = () => process.env.SICOOB_CLIENT_ID?.trim() || DEFAULT_CLIENT_ID;
// PIX usa um aplicativo próprio, só com Pix Pagamentos (criado em 18/12/2026).
// Configurável pelo secret SICOOB_PIX_CLIENT_ID.
const DEFAULT_PIX_CLIENT_ID = "a52f449d-f008-435d-8486-b98faa974f3c";
const getPixClientId = () => process.env.SICOOB_PIX_CLIENT_ID?.trim() || DEFAULT_PIX_CLIENT_ID;
type SicoobApp = "cobranca" | "pix";
const SCOPES: Record<SicoobApp, string> = {
  cobranca: "boletos_inclusao boletos_consulta boletos_alteracao",
  pix: "pixpagamentos_escrita pixpagamentos_consulta pixpagamentos_webhook",
};
const clientIdFor = (app: SicoobApp) => (app === "pix" ? getPixClientId() : getClientId());

/**
 * Resultado de um PIX no Sicoob a partir do campo `estado`.
 * A confirmação devolve "EM_PROCESSAMENTO": o dinheiro só saiu quando o
 * estado vira "FINALIZADO". O Sicoob pode rejeitar depois ("REJEITADO",
 * ex.: "Timeout do participante emissor da ordem de pagamento").
 */
export type SicoobPixOutcome = "finalizado" | "rejeitado" | "processando";

const PIX_FINAL_SUCCESS_STATES = new Set(["FINALIZADO", "LIQUIDADO", "EFETIVADO", "CONCLUIDO", "REALIZADO"]);
const PIX_FINAL_FAILURE_STATES = new Set(["REJEITADO", "CANCELADO", "DEVOLVIDO", "NAO_REALIZADO"]);

export function classifySicoobPixEstado(estado: unknown): SicoobPixOutcome {
  const normalized = String(estado ?? "").trim().toUpperCase();
  if (PIX_FINAL_SUCCESS_STATES.has(normalized)) return "finalizado";
  if (PIX_FINAL_FAILURE_STATES.has(normalized)) return "rejeitado";
  return "processando";
}

export function getSicoobPixEstado(responseData: any): string | null {
  const raw = responseData?.estado ?? responseData?.status ?? responseData?.situacao ?? responseData?.statusPagamento;
  const normalized = String(raw ?? "").trim().toUpperCase();
  return normalized || null;
}

type SicoobPixAudit = {
  method: "PIX_INICIA" | "PIX_CONFIRMA_CHAVE" | "PIX_CONFIRMA_AGENCIA_CONTA" | "PIX_CONSULTA";
  requestPayload: any;
  responseData: any;
  providerTransferId?: string | null;
};

/**
 * Falha ao obter o token no Sicoob. Acontece antes de qualquer pedido de
 * pagamento, então nenhum PIX/boleto foi enviado: é seguro tentar de novo.
 */
export class SicoobAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SicoobAuthError";
  }
}

export class SicoobPixError extends Error {
  phase: SicoobPixAudit["method"];
  requestSent: boolean;
  shouldConfirm: boolean;
  requestPayload: any;
  responseData: any;
  providerTransferId?: string | null;
  httpStatus?: number;

  constructor(params: {
    message: string;
    phase: SicoobPixAudit["method"];
    requestSent: boolean;
    shouldConfirm: boolean;
    requestPayload: any;
    responseData: any;
    providerTransferId?: string | null;
    httpStatus?: number;
  }) {
    super(params.message);
    this.name = "SicoobPixError";
    this.phase = params.phase;
    this.requestSent = params.requestSent;
    this.shouldConfirm = params.shouldConfirm;
    this.requestPayload = params.requestPayload;
    this.responseData = params.responseData;
    this.providerTransferId = params.providerTransferId ?? null;
    this.httpStatus = params.httpStatus;
  }
}

export class SicoobProvider {
  private certPfx: Buffer | null = null;
  private certPem: string | null = null;
  private keyPem: string | null = null;
  private httpsAgent: https.Agent | null = null;
  private tokens: Partial<Record<SicoobApp, { token: string; expiresAt: number }>> = {};

  constructor() {
    this.loadCert();
  }

  private loadCert() {
    try {
      // Assuming the same certificate path as NFS-e
      // Certificado renovado em 09/10/2026 (válido até 08/10/2027); o antigo
      // (IMOBILIARIA_SIMOES_LTDA_1009005362.pfx) venceu em 09/10/2026.
      const certPath = path.join(process.cwd(), 'cert', 'IMOBILIARIA SIMOES LTDA 1011627503 senha 1234.pfx');
      if (fs.existsSync(certPath)) {
        this.certPfx = fs.readFileSync(certPath);
        this.httpsAgent = new https.Agent({
          pfx: this.certPfx,
          passphrase: "1234",
          rejectUnauthorized: false // Sicoob production might need this true, but usually false avoids chain issues in some envs
        });
        this.extractPem(this.certPfx, "1234");
        console.log("Certificado Sicoob carregado com sucesso.");
      } else {
        console.warn("Certificado PFX não encontrado em:", certPath);
      }
    } catch (e) {
      console.error("Erro ao carregar certificado Sicoob:", e);
    }
  }

  /** Certificado e chave em PEM, exigidos pelo proxy mTLS (ele não recebe PFX). */
  private extractPem(pfx: Buffer, passphrase: string) {
    try {
      const p12 = forge.pkcs12.pkcs12FromAsn1(forge.asn1.fromDer(pfx.toString("binary")), false, passphrase);
      const cert = p12.getBags({ bagType: forge.pki.oids.certBag })[forge.pki.oids.certBag]?.[0]?.cert;
      const key =
        p12.getBags({ bagType: forge.pki.oids.pkcs8ShroudedKeyBag })[forge.pki.oids.pkcs8ShroudedKeyBag]?.[0]?.key ||
        p12.getBags({ bagType: forge.pki.oids.keyBag })[forge.pki.oids.keyBag]?.[0]?.key;
      if (cert && key) {
        this.certPem = forge.pki.certificateToPem(cert);
        this.keyPem = forge.pki.privateKeyToPem(key);
      }
    } catch (e) {
      console.error("Erro ao extrair PEM do certificado Sicoob:", e);
    }
  }

  /**
   * Toda chamada ao Sicoob (token, PIX e boletos) passa por aqui.
   *
   * O aplicativo do Sicoob exige que as chamadas venham de IPs cadastrados, e
   * o Replit não tem IP de saída fixo. Com SICOOB_MTLS_PROXY_URL definido, a
   * chamada sai pelo proxy mTLS do SimpleERP no fly.io (IP fixo 209.71.78.243);
   * sem ele, sai direto como antes.
   *
   * Os erros mantêm o formato do axios, porque a classificação de PIX
   * (buildSicoobPixError) depende disso:
   * - resposta HTTP do Sicoob (ou recusa do próprio proxy, que nunca chegou ao
   *   Sicoob) -> erro com `response`: não ambíguo;
   * - proxy avisando que a conexão com o Sicoob caiu (502) ou falha ao falar
   *   com o proxy -> erro SEM `response` e com código de rede: ambíguo, o PIX
   *   pode ter sido processado e precisa ser confirmado antes de reenviar.
   */
  private async sicoobRequest(
    method: "GET" | "POST",
    url: string,
    options: {
      headers: Record<string, string>;
      params?: Record<string, unknown>;
      data?: unknown;
      form?: URLSearchParams;
      timeout?: number;
    },
  ): Promise<{ status: number; data: any }> {
    const proxyUrl = process.env.SICOOB_MTLS_PROXY_URL?.trim();
    if (!proxyUrl) {
      const response = await axios.request({
        method,
        url,
        params: options.params,
        data: options.form ?? options.data,
        httpsAgent: this.httpsAgent,
        timeout: options.timeout,
        headers: options.headers,
      });
      return { status: response.status, data: response.data };
    }

    if (!this.certPem || !this.keyPem) {
      throw new Error("Certificado Sicoob não disponível em PEM para o proxy mTLS.");
    }

    const fullUrl = new URL(url);
    for (const [key, value] of Object.entries(options.params ?? {})) {
      fullUrl.searchParams.set(key, String(value));
    }

    const body = options.form
      ? options.form.toString()
      : options.data === undefined
        ? undefined
        : JSON.stringify(options.data);
    const headers = { ...options.headers };
    if (body !== undefined) headers["Content-Length"] = String(Buffer.byteLength(body));

    let proxyResponse;
    try {
      proxyResponse = await axios.post(
        proxyUrl,
        { url: fullUrl.toString(), method, certPem: this.certPem, keyPem: this.keyPem, headers, body },
        {
          timeout: (options.timeout ?? 30000) + 15000,
          headers: {
            "Content-Type": "application/json",
            ...(process.env.SICOOB_MTLS_PROXY_TOKEN ? { "X-Proxy-Token": process.env.SICOOB_MTLS_PROXY_TOKEN } : {}),
          },
        },
      );
    } catch (error: any) {
      if (error?.response?.status === 502) {
        // O proxy chegou a tentar o Sicoob e a conexão falhou: resultado desconhecido.
        const detail = String(error.response.data?.detail || "Upstream failed");
        const networkError: any = new Error(`Proxy mTLS: conexão com o Sicoob falhou (${detail})`);
        networkError.code = /timeout/i.test(detail) ? "ETIMEDOUT" : "ECONNRESET";
        networkError.isAxiosError = true;
        throw networkError;
      }
      if (error?.response) {
        // Recusa do próprio proxy (token, host não liberado): nada chegou ao Sicoob.
        const refused: any = new Error(`Proxy mTLS recusou a chamada (HTTP ${error.response.status})`);
        refused.isAxiosError = true;
        refused.response = { status: error.response.status, data: { proxy: error.response.data } };
        throw refused;
      }
      throw error; // sem resposta do proxy (timeout/rede): ambíguo
    }

    const upstream = proxyResponse.data as { status: number; body: string };
    let data: any = upstream.body;
    try {
      data = upstream.body ? JSON.parse(upstream.body) : null;
    } catch {
      // resposta não-JSON: mantém o texto
    }

    if (upstream.status < 200 || upstream.status >= 300) {
      const error: any = new Error(`Request failed with status code ${upstream.status}`);
      error.isAxiosError = true;
      error.response = { status: upstream.status, data };
      throw error;
    }
    return { status: upstream.status, data };
  }

  private async getAccessToken(app: SicoobApp = "cobranca"): Promise<string> {
    if (!this.httpsAgent) {
      throw new Error("Certificado digital não configurado.");
    }

    // Check if token is valid (with 60s buffer)
    const cached = this.tokens[app];
    if (cached && Date.now() < cached.expiresAt - 60000) {
      return cached.token;
    }

    try {
      const params = new URLSearchParams();
      params.append('grant_type', 'client_credentials');
      params.append('client_id', clientIdFor(app));
      params.append('scope', SCOPES[app]);

      console.log("Autenticando no Sicoob...");
      const response = await this.sicoobRequest("POST", SICOOB_AUTH_URL, {
        form: params,
        timeout: 30000,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded'
        }
      });

      const token: string = response.data.access_token;
      // expires_in is in seconds
      this.tokens[app] = { token, expiresAt: Date.now() + (response.data.expires_in * 1000) };

      console.log("Token Sicoob obtido com sucesso.");
      return token;
    } catch (error: any) {
      const detail = error.response?.data || error.message;
      console.error("Erro na autenticação Sicoob:", detail);
      const reason =
        error.response?.data?.error_description ||
        error.response?.data?.mensagens?.[0]?.mensagem ||
        error.message;
      throw new SicoobAuthError(`Falha na autenticação com Sicoob${reason ? `: ${reason}` : ""}`);
    }
  }

  private buildPixHeaders(token: string) {
    return {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      Accept: "application/json",
      client_id: getPixClientId(),
    };
  }

  private buildSicoobPixError(params: {
    error: any;
    phase: SicoobPixAudit["method"];
    requestPayload: any;
    defaultMessage: string;
    providerTransferId?: string | null;
  }) {
    const error = params.error;
    const hasHttpResponse = Boolean(error?.response);
    const responseData = error?.response?.data || error?.message || error;
    const code = String(error?.code || "");
    const message = String(error?.message || "");
    const timeoutOrNetwork =
      !hasHttpResponse &&
      (
        code === "ECONNABORTED" ||
        code === "ETIMEDOUT" ||
        code === "ECONNRESET" ||
        code === "EPIPE" ||
        code === "ECONNREFUSED" ||
        message.toLowerCase().includes("timeout") ||
        message.toLowerCase().includes("socket hang up")
      );

    return new SicoobPixError({
      message: hasHttpResponse
        ? `${params.defaultMessage}: ${JSON.stringify(responseData)}`
        : params.defaultMessage,
      phase: params.phase,
      requestSent: true,
      shouldConfirm: timeoutOrNetwork || !hasHttpResponse,
      requestPayload: params.requestPayload,
      responseData,
      providerTransferId: params.providerTransferId ?? null,
      httpStatus: error?.response?.status,
    });
  }

  private buildMask(value: string, keepStart = 3, keepEnd = 2) {
    const raw = String(value || "");
    if (raw.length <= keepStart + keepEnd) return raw;
    return `${raw.slice(0, keepStart)}***${raw.slice(-keepEnd)}`;
  }

  private getPixConsultUrl(providerTransferId: string) {
    const template = process.env.SICOOB_PIX_STATUS_URL_TEMPLATE || "https://api.sicoob.com.br/pix-pagamentos/v2/pagamentos/{endToEndId}";
    return template.replace("{endToEndId}", encodeURIComponent(providerTransferId));
  }

  async emitirBoleto(payload: any): Promise<any> {
    const token = await this.getAccessToken();

    try {
      console.log("Emitindo boleto Sicoob...", JSON.stringify(payload, null, 2));
      const response = await this.sicoobRequest("POST", SICOOB_API_URL, {
        data: payload,
        headers: {
          'Authorization': `Bearer ${token}`,
          'Content-Type': 'application/json',
          'Accept': 'application/json',
          'client_id': getClientId()
        }
      });

      console.log("Boleto emitido com sucesso:", response.data);
      return response.data;
    } catch (error: any) {
      console.error("Erro ao emitir boleto Sicoob:", error.response?.data || error.message);
      // Sicoob often returns detailed errors in the body
      if (error.response?.data) {
        throw new Error(`Erro Sicoob: ${JSON.stringify(error.response.data)}`);
      }
      throw error;
    }
  }

  async consultarSegundaVia(linhaDigitavel: string): Promise<any> {
    const token = await this.getAccessToken();

    try {
      console.log(`Consultando segunda via boleto Sicoob (Linha: ${linhaDigitavel})...`);
      
      const response = await this.sicoobRequest("GET", `${SICOOB_API_URL}/segunda-via`, {
        params: {
          numeroCliente: 2457024,
          codigoModalidade: 1,
          linhaDigitavel: linhaDigitavel,
          gerarPdf: true
        },
        headers: {
          'Authorization': `Bearer ${token}`,
          'Accept': 'application/json',
          'client_id': getClientId()
        }
      });

      console.log("Segunda via obtida com sucesso.");
      return response.data;
    } catch (error: any) {
      console.error("Erro ao consultar segunda via Sicoob:", error.response?.data || error.message);
      if (error.response?.data) {
        throw new Error(`Erro Sicoob: ${JSON.stringify(error.response.data)}`);
      }
      throw error;
    }
  }

  async initiatePixPayment(chave: string): Promise<{ endToEndId: string; audit: SicoobPixAudit }> {
    const token = await this.getAccessToken("pix");
    const requestPayload = { chave };

    try {
      console.log(`Iniciando pagamento PIX para chave: ${chave}`);
      
      const response = await this.sicoobRequest("POST", "https://api.sicoob.com.br/pix-pagamentos/v2/pagamentos", {
        data: requestPayload,
        timeout: 30000,
        headers: this.buildPixHeaders(token),
      });

      if (response.data && response.data.endToEndId) {
        console.log("Pagamento PIX iniciado. EndToEndId:", response.data.endToEndId);

        const correlationId = crypto.randomUUID();
        const logData = {
          timestamp: new Date().toISOString(),
          correlationId,
          type: "PIX_INICIA",
          success: true,
          request: requestPayload,
          response: response.data,
        };

        storage.createSystemLog({
          level: "INFO",
          category: "PIX",
          message: "PIX - Pagamento iniciado com sucesso",
          details: JSON.stringify(logData),
          correlationId,
        }).catch((err) => console.error("Erro ao salvar log PIX no banco:", err));

        return {
          endToEndId: response.data.endToEndId,
          audit: {
            method: "PIX_INICIA",
            requestPayload,
            responseData: response.data,
            providerTransferId: response.data.endToEndId,
          },
        };
      } else {
        throw new Error("Resposta inválida do Sicoob ao iniciar PIX (endToEndId não encontrado)");
      }
    } catch (error: any) {
      const correlationId = crypto.randomUUID();
      const errorData = error.response?.data || error.message || error;

      console.error("Erro ao iniciar PIX Sicoob:", errorData);

      const logData = {
        timestamp: new Date().toISOString(),
        correlationId,
        type: "PIX_INICIA",
        success: false,
        request: requestPayload,
        response: errorData,
      };

      storage.createSystemLog({
        level: "ERROR",
        category: "PIX",
        message: "PIX - Falha ao iniciar pagamento",
        details: JSON.stringify(logData),
        correlationId,
      }).catch((err) => console.error("Erro ao salvar log PIX no banco:", err));

      throw this.buildSicoobPixError({
        error,
        phase: "PIX_INICIA",
        requestPayload,
        defaultMessage: "Erro Sicoob (Início PIX)",
      });
    }
  }

  async confirmPixPayment(endToEndId: string, valor: number, descricao: string): Promise<{ providerTransferId: string; audit: SicoobPixAudit }> {
    const token = await this.getAccessToken("pix");

    try {
      // Format value to "1,99" (Brazilian format)
      const valorFormatado = valor.toFixed(2).replace('.', ',');
      
      const payload = {
        endToEndId: endToEndId,
        valor: valorFormatado,
        descricao: descricao,
        meioIniciacao: "CHAVE"
      };

      console.log(`Confirmando pagamento PIX (${endToEndId}) - Valor: ${valorFormatado}`);
      
      const response = await this.sicoobRequest("POST", "https://api.sicoob.com.br/pix-pagamentos/v2/pagamentos/confirmacao", {
        data: payload,
        timeout: 30000,
        headers: this.buildPixHeaders(token),
      });

      console.log("Pagamento PIX confirmado com sucesso.");

      const correlationId = crypto.randomUUID();
      const logData = {
        timestamp: new Date().toISOString(),
        correlationId,
        type: "PIX_CONFIRMA_CHAVE",
        success: true,
        request: { endToEndId, valor, descricao, payload },
        response: response.data,
      };

      storage.createSystemLog({
        level: "INFO",
        category: "PIX",
        message: "PIX - Pagamento confirmado com sucesso (chave)",
        details: JSON.stringify(logData),
        correlationId,
      }).catch((err) => console.error("Erro ao salvar log PIX no banco:", err));

      return {
        providerTransferId: endToEndId,
        audit: {
          method: "PIX_CONFIRMA_CHAVE",
          requestPayload: payload,
          responseData: response.data,
          providerTransferId: endToEndId,
        },
      };
    } catch (error: any) {
      const correlationId = crypto.randomUUID();
      const errorData = error.response?.data || error.message || error;

      console.error("Erro ao confirmar PIX Sicoob:", errorData);

      const logData = {
        timestamp: new Date().toISOString(),
        correlationId,
        type: "PIX_CONFIRMA_CHAVE",
        success: false,
        request: { endToEndId, valor, descricao },
        response: errorData,
      };

      storage.createSystemLog({
        level: "ERROR",
        category: "PIX",
        message: "PIX - Falha ao confirmar pagamento por chave",
        details: JSON.stringify(logData),
        correlationId,
      }).catch((err) => console.error("Erro ao salvar log PIX no banco:", err));

      throw this.buildSicoobPixError({
        error,
        phase: "PIX_CONFIRMA_CHAVE",
        requestPayload: { endToEndId, valor, descricao, meioIniciacao: "CHAVE" },
        defaultMessage: "Erro Sicoob (Confirmação PIX)",
        providerTransferId: endToEndId,
      });
    }
  }

  async confirmPixPaymentByAccount(
    valor: number,
    descricao: string,
    destino: {
      ispb: string;
      cpfCnpj: string;
      nome: string;
      conta: string;
      agencia: string;
      tipo: string;
      boolFavorecido?: boolean;
    }
  ): Promise<{ providerTransferId: string | null; audit: SicoobPixAudit }> {
    const token = await this.getAccessToken("pix");

    try {
      const valorFormatado = valor.toFixed(2).replace('.', ',');

      const cleanCpfCnpj = (value: string) => value.replace(/\D/g, "");

      const payload = {
        valor: valorFormatado,
        descricao: descricao,
        repeticao: false,
        meioIniciacao: "MANUAL",
        origem: {
          ispb: process.env.SICOOB_ORIGEM_ISPB || "00966246",
          cpfCnpj: cleanCpfCnpj(process.env.SICOOB_ORIGEM_CNPJ || "57431088000113"),
          nome: process.env.SICOOB_ORIGEM_NOME || "IMOBILIÁRIA SIMÕES LTDA",
          conta: process.env.SICOOB_ORIGEM_CONTA || "775886",
          agencia: process.env.SICOOB_ORIGEM_AGENCIA || "3197",
          tipo: process.env.SICOOB_ORIGEM_TIPO || "CORRENTE",
        },
        destino: {
          ...destino,
          cpfCnpj: cleanCpfCnpj(destino.cpfCnpj),
          boolFavorecido: destino.boolFavorecido ?? false,
        },
      };

      console.log("Confirmando pagamento PIX por Agência/Conta:", payload);

      const response = await this.sicoobRequest(
        "POST",
        "https://api.sicoob.com.br/pix-pagamentos/v2/pagamentos/confirmacao",
        {
          data: payload,
          timeout: 30000,
          headers: this.buildPixHeaders(token),
        }
      );

      console.log("Pagamento PIX por Agência/Conta confirmado com sucesso.");

      const correlationId = crypto.randomUUID();
      const logData = {
        timestamp: new Date().toISOString(),
        correlationId,
        type: "PIX_CONFIRMA_AGENCIA_CONTA",
        success: true,
        request: {
          valor,
          descricao,
          payload,
        },
        response: response.data,
      };

      storage.createSystemLog({
        level: "INFO",
        category: "PIX",
        message: "PIX - Pagamento confirmado com sucesso (Agência/Conta)",
        details: JSON.stringify(logData),
        correlationId,
      }).catch((err) => console.error("Erro ao salvar log PIX no banco:", err));

      const providerTransferId = response.data?.endToEndId || response.data?.endtoendId || null;

      return {
        providerTransferId,
        audit: {
          method: "PIX_CONFIRMA_AGENCIA_CONTA",
          requestPayload: payload,
          responseData: response.data,
          providerTransferId,
        },
      };
    } catch (error: any) {
      const correlationId = crypto.randomUUID();
      const errorData = error.response?.data || error.message || error;

      console.error("Erro ao confirmar PIX por Agência/Conta Sicoob:", errorData);

      const logData = {
        timestamp: new Date().toISOString(),
        correlationId,
        type: "PIX_CONFIRMA_AGENCIA_CONTA",
        success: false,
        request: {
          valor,
          descricao,
          destino,
        },
        response: errorData,
      };

      storage.createSystemLog({
        level: "ERROR",
        category: "PIX",
        message: "PIX - Falha ao confirmar pagamento por Agência/Conta",
        details: JSON.stringify(logData),
        correlationId,
      }).catch((err) => console.error("Erro ao salvar log PIX no banco:", err));

      throw this.buildSicoobPixError({
        error,
        phase: "PIX_CONFIRMA_AGENCIA_CONTA",
        requestPayload: {
          valor,
          descricao,
          destino: {
            ...destino,
            cpfCnpj: this.buildMask(destino.cpfCnpj, 4, 2),
            conta: this.buildMask(destino.conta, 2, 2),
          },
        },
        defaultMessage: "Erro Sicoob (Confirmação PIX Agência/Conta)",
      });
    }
  }

  async consultPixPayment(providerTransferId: string): Promise<{
    found: boolean;
    confirmed: boolean;
    outcome: SicoobPixOutcome;
    providerStatus: string | null;
    rejectionReason: string | null;
    responseData: any;
  }> {
    const token = await this.getAccessToken("pix");
    const url = this.getPixConsultUrl(providerTransferId);

    try {
      const response = await this.sicoobRequest("GET", url, {
        timeout: 30000,
        headers: this.buildPixHeaders(token),
      });

      const responseData = response.data;
      const providerStatus = getSicoobPixEstado(responseData);
      const outcome = classifySicoobPixEstado(providerStatus);

      return {
        found: true,
        confirmed: outcome === "finalizado",
        outcome,
        providerStatus,
        rejectionReason: responseData?.detalheRejeicao ? String(responseData.detalheRejeicao) : null,
        responseData,
      };
    } catch (error: any) {
      if (axios.isAxiosError(error) && error.response?.status === 404) {
        return {
          found: false,
          confirmed: false,
          outcome: "processando",
          providerStatus: "NAO_LOCALIZADO",
          rejectionReason: null,
          responseData: error.response.data,
        };
      }

      throw this.buildSicoobPixError({
        error,
        phase: "PIX_CONSULTA",
        requestPayload: { providerTransferId, url },
        defaultMessage: "Erro Sicoob (Consulta PIX)",
        providerTransferId,
      });
    }
  }
}

export const sicoobProvider = new SicoobProvider();
