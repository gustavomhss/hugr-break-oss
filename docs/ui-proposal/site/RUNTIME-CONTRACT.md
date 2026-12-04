# Contrato entre a proposta e o runtime

Referência: [`1b9fa81aab21822d4f68a5737d80ce4860759a88`](https://github.com/gustavomhss/hugr-break-oss/commit/1b9fa81aab21822d4f68a5737d80ce4860759a88), [PR #1](https://github.com/gustavomhss/hugr-break-oss/pull/1). Este documento separa capacidade existente, apresentação possível no frontend e contratos adicionais necessários para transformar a proposta em produto.

## Já existe e deve ser preservado

| Capacidade | Contrato verificado |
| --- | --- |
| Entrada local | `hugr-break ui` no diretório com `package.json` e script `test`; servidor em loopback com URL de sessão |
| Descoberta | `POST discover` executa `npm test`, retorna projeto, revisão, entradas, saída, código e cancelamento |
| Identidade | Entrada tipada por arquivo, `names[]` e `kinds[]`; `id` é índice da descoberta; identidades duplicadas são indisponíveis |
| Falhas | `before-error` em `fs/promises.writeFile` ou `rename`, com ENOSPC/EIO; uma aplicação por corpo selecionado na primeira operação elegível; hooks excluídos |
| Escopo | `npm test` inteiro roda; a seleção limita a injeção, não a execução |
| Alvo opcional | Caminho exato relativo ao projeto; export de seleção aceita ausência de alvo; formato legado manual tem regras diferentes |
| Execução | `POST run` aceita `test`, `preset`, `revision`, `target?`; valida seleção/revisão/origem; uma ação ativa |
| Progresso | `GET progress` com identificador da ação retorna `running` e últimos 64.000 caracteres de saída |
| Cancelamento | `POST cancel` confirma pedido; interrupção do grupo de processos e cleanup de serviços; resposta terminal inclui `cancelled` |
| Regra | `POST rule` retorna a seleção tipada e a falha; CLI reexecuta por `hugr-break test` |

Fontes: [servidor/API](https://github.com/gustavomhss/hugr-break-oss/blob/1b9fa81aab21822d4f68a5737d80ce4860759a88/src/test-ui.ts), [runner e CLI](https://github.com/gustavomhss/hugr-break-oss/blob/1b9fa81aab21822d4f68a5737d80ce4860759a88/src/test-runner.ts), [interceptação](https://github.com/gustavomhss/hugr-break-oss/blob/1b9fa81aab21822d4f68a5737d80ce4860759a88/src/test-preload.ts).

## Alterações de frontend que usam a API atual

- Layout, hierarquia, responsividade, busca, arquivos recolhíveis e renderização progressiva.
- Equivalência de drag/drop, clique, toque e teclado; foco visível, anúncios e estados indisponíveis.
- Resumo explícito do escopo de injeção e do comando inteiro; uma condição por execução; substituição/remoção.
- Opção secundária de alvo relativo, mensagens de validação e estado de revisão obsoleta.
- Exibição separada de código da suíte, `attempted`, `hits`, `missed` e cancelamento.
- Snapshot do rascunho no início da execução; resultado não é renomeado por mudanças posteriores.
- Guardar no navegador a regra já validada junto ao resultado para exportá-la sem reinterpretar o rascunho atual.
- Progressivamente revelar saída bruta, regra exportada, instrução de replay e CI.

Não é preciso expandir o catálogo de falhas ou mudar o modelo de testes para entregar essa camada.

## Ajustes necessários para experiência robusta

| Prioridade | Necessidade | Limitação atual | Contrato recomendado |
| --- | --- | --- | --- |
| P0 | Veredito da suíte e cobertura confiáveis por teste | API só expõe código agregado e texto do reporter; `attempt` não carrega identidade | Eventos estruturados de início/término por identidade tipada, outcome, duração e tentativa de injeção; agregar por esses dados |
| P0 | Drilldown sem ambiguidade | API remove o arquivo do hit e conserva só nome unido por ` > ` e caminho | Preservar `file`, `names[]`, `kinds[]`, identidade do teste, operação, código, caminho atingido e opcional destino de rename |
| P0 | Cancelamento com evidência parcial honesta | Após abortar, runner não lê os records; arrays vazios não significam zero operações | Estado terminal `cancelled`, `evidenceComplete:false` e retenção dos registros válidos já emitidos, quando implementada |
| P0 | Repetir/salvar a execução correta | `rule` usa seleção/revisão da descoberta atual; resultado não tem identidade persistente | Retornar `runId`, snapshot da seleção, regra validada, revisão e estado final; export por snapshot, não por rascunho |
| P1 | Reconectar depois de refresh | Endpoint de progresso só conhece a ação ativa e perde resultado terminal | Leitura por `runId`, estados `running/cancelling/completed/cancelled/failed`, retenção limitada e reconciliação da sessão |
| P1 | Projeto claro antes de descobrir | Nome do projeto chega somente após executar a descoberta | Endpoint local de sessão/metadados: diretório exibível, nome, comando e capacidades do adaptador; leitura sem executar testes |
| P1 | Vazio, runner não suportado e erro distinguíveis | `entries:[]` não separa essas causas | Estado/capacidades de descoberta tipados e razão explícita; preservar saída bruta como apoio |
| P1 | Progresso incremental para suíte grande | Polling devolve uma janela de texto sem cursor e sem eventos por teste | Sequência/cursor, indicação de truncamento e eventos estruturados; continuar oferecendo saída original |
| P2 | Abrir/trocar projeto dentro da janela | Nenhum picker, endpoint de switch ou bridge de arquivos | Integração local confiável com nova sessão; não simular acesso ao disco por uma página hospedada |

P0 identifica os contratos necessários para afirmar com segurança os detalhes da experiência; não significa que o runtime funcional atual está quebrado. O frontend pode entregar uma versão honesta usando resumo agregado e saída bruta enquanto esses contratos evoluem.

## Semântica que não pode ser alterada por aparência

1. **“3 selecionados” não significa “3 executados”.** O comando completo continua rodando. A fixture tem 11 testes, apesar de Checkout ter três corpos selecionados.
2. **Suíte verde não prova injeção.** O experimento de leitura passa com zero hits. O CLI retorna 3 nesse caso.
3. **Aplicação parcial não significa gate reprovado.** Com alvo `order.tmp`, Checkout passa e tem 2/3 hits; o selector do grupo recebeu aplicação. O contrato atual não exige um hit por teste do grupo.
4. **Cancelado não é 0%.** `hits:[]`, `attempted:0` e `missed:true` no abort são dados incompletos do caminho atual, não prova de ausência da falha.
5. **Nomes de exibição não são IDs.** `Shared name` pode ser grupo ou caso, e `Checkout > unrelated literal name` é um nome literal. Usar os arrays tipados.
6. **Caminho previsto não é caminho atingido.** Sem alvo exato, Disco cheio atinge `other.json` neste exemplo. Mostrar evidência concreta.
7. **A suíte é dona das asserções.** A mensagem “previous order preserved” e a aprovação de retry vêm do teste existente, não de uma asserção criada pela UI.
8. **Uma regra corresponde a um snapshot.** Alterar seleção, condição ou alvo prepara uma nova tentativa e não transforma resultados antigos.

## Repetição e CI

O export real mantém esta estrutura:

```json
{
  "selection": {
    "file": "orders.test.mjs",
    "names": ["Checkout", "save an order"],
    "kinds": ["suite", "test"]
  },
  "fault": {
    "kind": "before-error",
    "id": "rename",
    "operation": "rename",
    "code": "EIO",
    "target": { "path": "order.tmp" }
  }
}
```

O comando de produto é `npx hugr-break test`, executado no diretório do projeto que contém a regra e as dependências da suíte. Durante esta revisão, usar o CLI compilado do commit fixado: o RC público `hugr_break@0.1.0-rc.1` antecede a UI do draft. O redesenho não deve sugerir que esse RC já inclui a proposta ou a integração presente no PR.

Ao montar a receita de CI do commit de referência, use checkouts irmãos: **`project/` para o projeto e `break-runtime/` para o runtime**. Uma cópia em `.break-runtime` dentro de `project/` pode ser descoberta pelo `node --test` do projeto e acrescentar os próprios testes do Break à suíte. Instale as dependências e execute o replay com `working-directory: project`, apontando para `node ../break-runtime/dist/cli.js test --fault ./break.fault.json`. Compile o Break em `working-directory: break-runtime`.

As capturas extras confirmam o gesto sem alvo exato: renomear em `save an order` passa com 1/1 hit em `order.tmp`; disco cheio no mesmo caso falha a suíte com 1/1 hit em `other.json`; renomear em Checkout passa com 2/3 hits em `order.tmp`. O caminho exato permanece opcional, não um pré-requisito para a experiência básica.

| Saída CLI | Significado |
| --- | --- |
| 0 | Suíte passou e cada selector configurado recebeu ao menos um hit |
| Código não zero da suíte | O runner preserva a falha da suíte; no exemplo padrão foi 1 |
| 2 | Uso/configuração inválidos ou arquivo de regra ilegível |
| 3 | Suíte passou, mas pelo menos um selector não recebeu hit |
| 4 | Erro interno de execução capturado pelo CLI |

O valor 3 não cria um requisito de cobertura integral por caso. Uma opção futura para exigir aplicação em todos os testes seria uma mudança explícita de política/contrato, fora da proposta atual.

## Evidência e limites de qualificação

Os testes existentes [test-ui.test.ts](https://github.com/gustavomhss/hugr-break-oss/blob/1b9fa81aab21822d4f68a5737d80ce4860759a88/tests/test-ui.test.ts) e [test-suite.test.ts](https://github.com/gustavomhss/hugr-break-oss/blob/1b9fa81aab21822d4f68a5737d80ce4860759a88/tests/test-suite.test.ts) passaram, incluindo cancelamento e cleanup de fixture-service. As reproduções adicionais confirmam os dados do exemplo em Linux x64, Node 24.22.3. O [CI original](https://github.com/gustavomhss/hugr-break-oss/actions/runs/47244730531) qualificou o commit fixado nas duas versões Node do handoff.

Isso qualifica os comportamentos observados nessa fixture sintética. Não é teste de um projeto do usuário, de toda suíte arbitrária, de performance com milhares de casos ou de uma integração nova do redesign.
