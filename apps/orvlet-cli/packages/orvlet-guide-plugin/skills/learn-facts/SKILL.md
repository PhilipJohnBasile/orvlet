---
name: learn-facts
description: "Propose facts from a document, a selected page or the conversation for the user to teach a local MLX model in Orvlet, as an orvlet-learn-facts block the user approves fact by fact."
when_to_use: "Use when the user asks Orvlet to learn, remember into a model, or teach a local model facts from an attached document, a page selection they sent, pasted text or something they said."
---

# Learn facts (Orvlet desktop)

Orvlet can teach a local MLX model a short fact by training a small adapter for that fact alone. It keeps the
fact only if three check questions are answered with the answer and unrelated questions keep the model's
original answers. The user approves every fact in the chat; you only propose them.

## How to propose

1. Read the source the user gave you (an attached document, a page selection, pasted text, or their own
   words). Use only facts that the source states explicitly. Never invent, generalize or combine facts.
2. Prefer short personal or project facts with one clear answer ("The project's code name is Larkspur.").
   Skip general knowledge, opinions, instructions, secrets, credentials and anything the user did not mean
   to be remembered. At most 8 facts.
3. For each fact write:
   - `statement`: one sentence that states the fact, addressed to the user ("Your ...") when it is about them.
   - `question`: the question the fact answers.
   - `answer`: the shortest answer (a name, a number or a few words) that appears in the statement.
   - `checkQuestions`: exactly three other questions with the same answer, each phrased differently from
     `question` and from each other.
4. Reply with one fenced block whose info string is `orvlet-learn-facts`, containing JSON only:

```orvlet-learn-facts
{
  "source": "onboarding-notes.md",
  "facts": [
    {
      "statement": "Your project's code name is Larkspur.",
      "question": "What is my project's code name?",
      "answer": "Larkspur",
      "checkQuestions": [
        "What do we call the project internally?",
        "Tell me the project's code name.",
        "The project goes by which code name?"
      ]
    }
  ]
}
```

Add `"model": "<library model id>"` only when the user named the model to teach. Before the block, say in
one sentence which source you used. After it, tell the user to choose **Learn this fact** on each fact they
want kept. Do not claim that anything was learned: the card in the chat shows the outcome.
