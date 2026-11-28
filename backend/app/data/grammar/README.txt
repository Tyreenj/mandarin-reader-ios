The grammar exercise bank. The server reads every .txt file in this folder (except this one) when it
starts, so after editing, restart the server (Docker: docker compose up -d --build).

One block per grammar point:

  == 过 (经历)                       title; for a point that already exists, this must match it exactly
  level: HSK2                        these three lines and "ex:" are only needed for a new point
  en: guo - past experience
  about: What the pattern means and how to use it, on one line.
  ex: 我去过中国。(I have been to China.)      one or more examples

  F: sentence with ___ | right word | wrong word | wrong word | English meaning
  O: English meaning | tiles/in/the/right/order | another/accepted/order
  S: English meaning | the correct sentence | a wrong sentence | another wrong one

F = fill in the blank. The first word after the sentence is the right one.
O = put the tiles in order. Tiles are separated by "/". Give every order that is also correct.
S = pick the correct sentence. The first sentence is the right one.
The app shuffles the choices. Any line may end with " # a note shown after answering".
Lines starting with // are ignored.
