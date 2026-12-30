// Read simple command positions without expanding variables or running the shell.
// Quoted pipes in filters and comments must never start a command.
const prefix=new Set(["if","elif","then","else","while","until","do","!","{","("]);
const controls=new Set(["for","in","case","esac","fi","done","break","continue","return","function","[[","[","}","]]","]"]);

export function shellCommands(script) {
  const result=[];
  let i=0;
  function scan(depth) {
    let words=[],word="",quote="",pattern=false,condition=false;
    function flush(){
      if(word==="[[")condition=true;
      if(word==="]]")condition=false;
      if(word==="in" && words[0]==="case")pattern=true;
      if(word)words.push(word);
      word="";
    }
    function emit(){
      flush();
      while(prefix.has(words[0]) || /^[A-Za-z_]\w*=/.test(words[0]??""))words.shift();
      if(words[0]==="case")pattern=true;
      if(words[0]==="esac")pattern=false;
      if(words.length && !pattern && !controls.has(words[0]))result.push(words);
      words=[];
    }
    while(i<script.length){
      const ch=script[i++];
      if(ch==="\\" && quote!=="'"){
        const next=script[i++];
        if(next && next!=="\n")word+=next;
      }else if(ch==="$" && script[i]==="(" && quote!=="'" && depth<12){
        i++;
        word+="$()";
        scan(depth+1);
      }else if(quote){
        if(ch===quote)quote="";
        else word+=ch;
      }else if(ch==="'" || ch==='"')quote=ch;
      else if(ch==="#" && !word){
        while(i<script.length && script[i]!=="\n")i++;
      }else if(ch===")" && pattern){
        word="";words=[];pattern=false;
      }else if(ch===")" && depth){
        emit();return;
      }else if(ch===";" && script[i]===";"){
        emit();i++;pattern=true;
      }else if(ch==="\n" || ch===";" || ch==="|" || ch==="&"){
        if(condition)flush();
        else if(ch==="&" && script[i-2]===">")word+=ch;
        else emit();
      }else if(/\s/.test(ch))flush();
      else word+=ch;
    }
    if(!quote)emit();
  }
  scan(0);
  return result;
}
